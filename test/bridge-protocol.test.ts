import { describe, expect, it } from "vitest";
import {
  BRIDGE_ERRORS, BRIDGE_LIMITS, BridgeError, NEGOTIATED_LIMITS, PING, PONG, type BridgeErrorCode, type HelloAckMessage, type HelloMessage,
} from "../src/bridge/protocol.js";
import {
  base64Size, decodeFrame, encodeMessage, encodeRequest, parseBridgeToken, parseCapabilities, parseClientMessage, parseOperation, parseServerMessage, remainingMs, utf8Bytes,
  validateWhatsAppResult, validDeviceLabel,
} from "../src/bridge/validate.js";
import { BEEPER_CAPABILITY, BEEPER_WRITE_CAPABILITY } from "../src/bridge/beeper-contract.js";
import { WHATSAPP_CAPABILITY, WHATSAPP_READ_TOOLS, type WhatsAppOperation } from "../src/bridge/whatsapp-contract.js";
import { parseQuery } from "../src/messages/query.js";

const TENANT = `t_${"a".repeat(26)}`;
const ID = "0123456789abcdef0123456789abcdef";
const CHAT = "whatsapp://chat/15551234567@s.whatsapp.net";
const OTHER = "whatsapp://chat/120363000000000000@g.us";
const AT = "2026-12-26T18:55:00Z";
const hello: HelloMessage = { v: 1, type: "hello", bridgeVersion: "0.1.0", deviceLabel: "Mac Studio", mode: "start", capabilities: [WHATSAPP_CAPABILITY] };
const ack: HelloAckMessage = { v: 1, type: "hello_ack", tenantId: TENANT, deviceId: ID, connectionId: ID, limits: { ...NEGOTIATED_LIMITS } };
const request = { v: 1, type: "rpc_request", id: ID, provider: "whatsapp", tool: "get_messages", args: { op: "read", chat: CHAT, range: { limit: 30 } }, deadlineMs: 1_798_311_615_000 };
const message = (extra: object = {}) => ({ uri: `${CHAT}/msg/A1`, chat: CHAT, from: "me", at: AT, text: "Example message", ...extra });
const chat = (extra: object = {}) => ({ uri: CHAT, name: "Robin", kind: "person", archived: false, lastMessageAt: AT, ...extra });

const codeOf = (work: () => unknown): BridgeErrorCode | "none" => {
  try { work(); return "none"; } catch (error) { if (error instanceof BridgeError) return error.code; throw error; }
};
const client = (value: unknown) => codeOf(() => parseClientMessage(JSON.stringify(value)));
const server = (value: unknown) => codeOf(() => parseServerMessage(JSON.stringify(value)));

const OPERATIONS: Array<[tool: string, args: WhatsAppOperation, result: unknown]> = [
  ["get_messages", { op: "listChats", includeArchived: true }, [chat(), chat({ uri: OTHER, kind: "group", archived: true, lastMessageAt: null })]],
  ["search_messages", { op: "listChats", includeArchived: false }, [chat()]],
  ["message_digest", { op: "listChats", includeArchived: true }, []],
  ["get_messages", { op: "read", chat: CHAT, range: { around: `${CHAT}/msg/A1`, since: AT, until: AT, limit: 100 } }, [message({ attachments: [{ item: 4, name: "a.pdf", type: "", size: null }] })]],
  ["search_messages", { op: "search", filter: { terms: ["hello", "the plan"], chats: [CHAT], from: "Robin", limit: 50 } }, [message()]],
  ["message_digest", { op: "since", time: "2026-12-26T00:00:00.000Z", includeArchived: true, perChat: 200, chats: [CHAT, OTHER] }, [{ chat: chat(), count: 9, firstAt: AT, lastAt: AT, messages: [message()] }]],
  ["get_attachment", { op: "attachment", message: `${CHAT}/msg/A1`, item: 4, maxBytes: 524_288 }, { kind: "bytes", name: "example.pdf", type: "application/pdf", size: 3, data: "YWJj" }],
  ["get_attachment", { op: "attachment", message: `${CHAT}/msg/A1`, item: 4, maxBytes: 524_288, format: "text" }, { kind: "text", name: "example.pdf", type: "application/pdf", size: 3, text: { status: "ok", chars: 2, truncated: false, text: "ab" } }],
  ["get_attachment", { op: "attachment", message: `${CHAT}/msg/A1`, item: 4, maxBytes: 10 }, { kind: "too_large", size: 11 }],
  ["get_attachment", { op: "attachment", message: `${CHAT}/msg/A1`, item: 4, maxBytes: 10 }, { kind: "missing" }],
];

describe("bridge envelopes", () => {
  it("accepts each valid message", () => {
    expect(parseClientMessage(JSON.stringify(hello))).toEqual(hello);
    expect(parseClientMessage(PING)).toEqual({ v: 1, type: "ping" });
    expect(parseServerMessage(PONG)).toEqual({ v: 1, type: "pong" });
    expect(parseServerMessage(JSON.stringify(ack))).toEqual(ack);
    expect(parseServerMessage(JSON.stringify(request))).toMatchObject({ type: "rpc_request", request: { id: ID, tool: "get_messages" } });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "rpc_response", id: ID, ok: true, result: null }))).toEqual({ type: "rpc_response", response: { id: ID, ok: true, result: null } });
    for (const [code, retryable] of Object.entries(BRIDGE_ERRORS)) expect(client({ v: 1, type: "rpc_response", id: ID, ok: false, error: { code, retryable } })).toBe("none");
  });

  it("accepts a hello with either version of Beeper, and never a write capability below another version", () => {
    const connection = "a".repeat(32);
    for (const beeper of [BEEPER_CAPABILITY, BEEPER_WRITE_CAPABILITY]) expect(client({ ...hello, capabilities: [WHATSAPP_CAPABILITY, { ...beeper, connection }] })).toBe("none");
    for (const wrong of [{ ...BEEPER_CAPABILITY, readOnly: false }, { ...BEEPER_CAPABILITY, tools: BEEPER_WRITE_CAPABILITY.tools }, { ...BEEPER_WRITE_CAPABILITY, version: 2 }, BEEPER_WRITE_CAPABILITY])
      expect(client({ ...hello, capabilities: [wrong === BEEPER_WRITE_CAPABILITY ? wrong : { ...wrong, connection }] })).toBe("PROTOCOL_ERROR");
  });

  it("marks no code of a write as one to try again, and its message is only the code", () => {
    const codes: BridgeErrorCode[] = ["DRAFT_EXISTS", "DRAFT_CHANGED", "PARTICIPANTS_CHANGED", "PARTICIPANTS_INCOMPLETE", "CHAT_NOT_WRITABLE", "APPROVAL_REQUIRED", "APPROVAL_EXPIRED", "CONTENT_HASH_MISMATCH", "REPLAY_DETECTED",
      "WRITE_REFUSED", "SEND_OUTCOME_UNKNOWN", "DRAFT_OUTCOME_UNKNOWN"];
    for (const code of codes) {
      expect(new BridgeError(code)).toMatchObject({ message: code, retryable: false });
      expect(client({ v: 1, type: "rpc_response", id: ID, ok: false, error: { code, retryable: true } })).toBe("PROTOCOL_ERROR");
    }
  });

  it("refuses a missing or unsupported version, an unknown type and a value that is not an object", () => {
    const { v: _, ...noVersion } = hello;
    expect(client(noVersion)).toBe("PROTOCOL_ERROR");
    expect(client({ ...hello, v: "1" })).toBe("PROTOCOL_ERROR");
    expect(client({ ...hello, v: 2 })).toBe("UNSUPPORTED_VERSION");
    expect(server({ ...ack, v: 2 })).toBe("UNSUPPORTED_VERSION");
    expect(client({ v: 1, type: "exec" })).toBe("PROTOCOL_ERROR");
    expect(client([hello])).toBe("PROTOCOL_ERROR");
    expect(client(null)).toBe("PROTOCOL_ERROR");
    expect(codeOf(() => parseServerMessage("{"))).toBe("PROTOCOL_ERROR");
    // Each side refuses the messages of its own direction.
    expect(server(hello)).toBe("PROTOCOL_ERROR");
    expect(client(ack)).toBe("PROTOCOL_ERROR");
    expect(client(request)).toBe("PROTOCOL_ERROR");
  });

  it("refuses an unknown field in every envelope", () => {
    for (const value of [hello, { v: 1, type: "ping" }, { v: 1, type: "rpc_response", id: ID, ok: true, result: [] }]) {
      expect(client(value)).toBe("none");
      expect(client({ ...value, extra: 1 })).toBe("PROTOCOL_ERROR");
    }
    for (const value of [ack, { v: 1, type: "pong" }, request]) expect(server({ ...value, extra: 1 })).toBe("PROTOCOL_ERROR");
    expect(server({ ...ack, limits: { ...ack.limits, extra: 1 } })).toBe("PROTOCOL_ERROR");
  });

  it("refuses a bad correlation ID and a bad deadline", () => {
    for (const id of ["", "ABC", ID.toUpperCase(), `${ID}0`, 7]) {
      expect(server({ ...request, id })).toBe("PROTOCOL_ERROR");
      expect(client({ v: 1, type: "rpc_response", id, ok: true, result: [] })).toBe("PROTOCOL_ERROR");
    }
    for (const deadlineMs of [0, -1, 1.5, "1", null]) expect(server({ ...request, deadlineMs })).toBe("PROTOCOL_ERROR");
  });

  it("needs exactly one of result and error, and the fixed retry flag", () => {
    const base = { v: 1, type: "rpc_response", id: ID };
    const error = { code: "SOURCE_UNAVAILABLE", retryable: true };
    expect(client({ ...base, ok: true })).toBe("PROTOCOL_ERROR");
    expect(client({ ...base, ok: true, result: [], error })).toBe("PROTOCOL_ERROR");
    expect(client({ ...base, ok: false, result: [] })).toBe("PROTOCOL_ERROR");
    expect(client({ ...base, ok: false, error: { ...error, retryable: false } })).toBe("PROTOCOL_ERROR");
    expect(client({ ...base, ok: false, error: { ...error, message: "/Users/robin" } })).toBe("PROTOCOL_ERROR");
    expect(client({ ...base, ok: false, error: { code: "toString", retryable: true } })).toBe("PROTOCOL_ERROR");
  });

  it("accepts only the complete WhatsApp capability, one time", () => {
    const with_ = (change: object) => codeOf(() => parseCapabilities([{ ...WHATSAPP_CAPABILITY, ...change }]));
    expect(with_({})).toBe("none");
    expect(with_({ readOnly: false })).toBe("PROTOCOL_ERROR");
    expect(with_({ provider: "imessage" })).toBe("PROTOCOL_ERROR");
    expect(with_({ version: 2 })).toBe("PROTOCOL_ERROR");
    expect(with_({ tools: WHATSAPP_READ_TOOLS.slice(1) })).toBe("PROTOCOL_ERROR");
    expect(with_({ tools: [...WHATSAPP_READ_TOOLS, "send_message"] })).toBe("PROTOCOL_ERROR");
    expect(with_({ tools: [...WHATSAPP_READ_TOOLS.slice(1), WHATSAPP_READ_TOOLS[1]] })).toBe("PROTOCOL_ERROR");
    expect(codeOf(() => parseCapabilities([WHATSAPP_CAPABILITY, WHATSAPP_CAPABILITY]))).toBe("PROTOCOL_ERROR");
  });

  it("lets the server lower a limit and never raise one", () => {
    expect(server({ ...ack, limits: { ...ack.limits, maxInflight: 1 } })).toBe("none");
    for (const key of Object.keys(ack.limits) as Array<keyof typeof ack.limits>) expect(server({ ...ack, limits: { ...ack.limits, [key]: ack.limits[key] + 1 } }), key).toBe("PROTOCOL_ERROR");
  });

  it("refuses a request limit that no valid request fits", () => {
    const limited = (maxRequestBytes: number) => server({ ...ack, limits: { ...ack.limits, maxRequestBytes } });
    // The shortest request with the time of today: 13 digits.
    const shortest = encodeRequest({ id: ID, provider: "whatsapp", tool: "get_messages", args: { op: "listChats", includeArchived: true }, deadlineMs: request.deadlineMs });
    expect(utf8Bytes(shortest)).toBe(BRIDGE_LIMITS.minRequestBytes);
    expect(codeOf(() => parseServerMessage(shortest, { maxRequestBytes: BRIDGE_LIMITS.minRequestBytes }))).toBe("none");
    expect(limited(BRIDGE_LIMITS.minRequestBytes)).toBe("none");
    expect(limited(BRIDGE_LIMITS.minRequestBytes - 1)).toBe("PROTOCOL_ERROR");
    expect(limited(1)).toBe("PROTOCOL_ERROR");
  });

  it("checks tokens and labels", () => {
    const secret = "S".repeat(43);
    expect(parseBridgeToken(`wdb_${TENANT}.${ID}.${secret}`)).toEqual({ tenantId: TENANT, deviceId: ID });
    for (const bad of [`wdb_${TENANT}.${ID}.${secret}\n`, ` wdb_${TENANT}.${ID}.${secret}`, `wdb_${TENANT}.${ID}.${secret}S`, `${TENANT}.${ID}.${secret}`, undefined, 4]) expect(parseBridgeToken(bad)).toBeNull();
    for (const good of ["Mac Studio", "a", "\u00e9".repeat(64)]) expect(validDeviceLabel(good), good).toBe(true);
    for (const bad of ["", "   ", "a".repeat(65), "a\nb", "a\u202eb", "\ud800", 1]) expect(validDeviceLabel(bad)).toBe(false);
  });
});

describe("frames", () => {
  it("refuses a binary frame and invalid UTF-8", () => {
    expect(codeOf(() => decodeFrame(Buffer.from(PING), true))).toBe("PROTOCOL_ERROR");
    expect(codeOf(() => decodeFrame(Uint8Array.of(0x22, 0xff, 0x22), false))).toBe("PROTOCOL_ERROR");
    expect(decodeFrame(Buffer.from(PING), false)).toBe(PING);
  });

  it("counts encoded bytes, not characters", () => {
    // One euro sign is one character and three bytes.
    const text = "\u20ac".repeat(10);
    expect(utf8Bytes(text)).toBe(30);
    expect(codeOf(() => decodeFrame(text, false, 29))).toBe("PAYLOAD_TOO_LARGE");
    expect(codeOf(() => decodeFrame(text, false, 30))).toBe("none");
    expect(codeOf(() => encodeMessage([text], 33))).toBe("PAYLOAD_TOO_LARGE");
    expect(codeOf(() => encodeMessage([text], 34))).toBe("none");
    expect(codeOf(() => decodeFrame("a".repeat(BRIDGE_LIMITS.maxMessageBytes + 1), false))).toBe("PAYLOAD_TOO_LARGE");
  });

  it("applies the smaller limits of a handshake and a request", () => {
    expect(client({ ...hello, deviceLabel: "\u20ac".repeat(3_000) })).toBe("PAYLOAD_TOO_LARGE");
    expect(server({ ...request, args: { op: "read", x: "\u20ac".repeat(82_000) } })).toBe("PAYLOAD_TOO_LARGE");
  });
});

describe("operations and their results", () => {
  it.each(OPERATIONS)("%s accepts a valid %o", (tool, args, result) => {
    expect(parseOperation("whatsapp", tool, args)).toEqual({ tool, args });
    expect(validateWhatsAppResult(args, result)).toEqual(result);
    expect(JSON.parse(encodeRequest({ id: ID, provider: "whatsapp", tool, args, deadlineMs: 5 } as Parameters<typeof encodeRequest>[0]))).toMatchObject({ v: 1, type: "rpc_request", tool, args });
  });

  it("refuses the result of another operation, except an empty list", () => {
    // A read and a search both give messages, and the scope check tells them apart.
    const shape = (op: string) => op === "search" ? "read" : op;
    for (const [, args] of OPERATIONS) for (const [, other, result] of OPERATIONS) {
      if (shape(args.op) === shape(other.op) || Array.isArray(result) && !result.length) continue;
      expect(codeOf(() => validateWhatsAppResult(args, result)), `${args.op} ${other.op}`).toBe("PROTOCOL_ERROR");
    }
  });

  it("forbids every other provider, tool and operation before it reads the arguments", () => {
    const op = (provider: string, tool: string, args: unknown) => codeOf(() => parseOperation(provider, tool, args));
    expect(op("imessage", "get_messages", { op: "read" })).toBe("FORBIDDEN_OPERATION");
    for (const tool of ["send_message", "delete_message", "check_request", "toString", "__proto__", ""]) expect(op("whatsapp", tool, { op: "read" })).toBe("FORBIDDEN_OPERATION");
    for (const name of ["resolveChat", "countMatches", "check", "sql", "constructor", "send", undefined, 4]) expect(op("whatsapp", "get_messages", { op: name })).toBe("FORBIDDEN_OPERATION");
    // Each tool has its own operations only.
    expect(op("whatsapp", "get_messages", { op: "search", filter: {} })).toBe("FORBIDDEN_OPERATION");
    expect(op("whatsapp", "search_messages", { op: "attachment" })).toBe("FORBIDDEN_OPERATION");
    expect(op("whatsapp", "get_attachment", { op: "listChats", includeArchived: true })).toBe("FORBIDDEN_OPERATION");
    expect(op("whatsapp", "get_messages", null)).toBe("FORBIDDEN_OPERATION");
  });

  it("refuses arguments outside the limits", () => {
    const read = (range: object, uri = CHAT) => codeOf(() => parseOperation("whatsapp", "get_messages", { op: "read", chat: uri, range: { limit: 1, ...range } }));
    const search = (filter: object) => codeOf(() => parseOperation("whatsapp", "search_messages", { op: "search", filter: { terms: ["a"], chats: [CHAT], limit: 1, ...filter } }));
    const since = (args: object) => codeOf(() => parseOperation("whatsapp", "message_digest", { op: "since", time: AT, includeArchived: true, perChat: 1, chats: [CHAT], ...args }));
    const attachment = (args: object) => codeOf(() => parseOperation("whatsapp", "get_attachment", { op: "attachment", message: `${CHAT}/msg/A1`, item: 1, maxBytes: 1, ...args }));
    expect([read({}), search({}), since({}), attachment({})]).toEqual(["none", "none", "none", "none"]);
    const bad = [
      read({}, "whatsapp://chat/robin"), read({}, "whatsapp:*"), read({ around: `${OTHER}/msg/A1` }), read({ around: "A1" }), read({ limit: 101 }), read({ limit: 0 }), read({ limit: 1.5 }),
      read({ since: "2026-12-27T00:00:00Z", until: "2026-12-26T00:00:00Z" }), read({ since: "yesterday" }), read({ since: "2026-02-31T00:00:00Z" }), read({ since: "2026-12-26T00:00:00+01:00" }), read({ path: "/etc/passwd" }),
      search({ terms: [] }), search({ terms: ["a", "a"] }), search({ terms: Array.from({ length: 21 }, (_, i) => `t${i}`) }), search({ terms: ["x".repeat(300), "y".repeat(300)] }), search({ from: "x".repeat(201) }),
      search({ limit: 51 }), search({ chats: undefined }), search({ chats: [CHAT, CHAT] }), search({ chats: Array.from({ length: 10_001 }, (_, i) => `whatsapp://chat/${i}@g.us`) }),
      since({ perChat: 201 }), since({ chats: undefined }), since({ time: "24h" }),
      attachment({ item: 0 }), attachment({ item: 2 ** 53 }), attachment({ maxBytes: 524_289 }), attachment({ format: "base64" }), attachment({ message: CHAT }),
    ];
    expect(bad).toEqual(bad.map(() => "INVALID_REQUEST"));
    expect(search({ chats: [] })).toBe("none");
  });

  it("accepts the terms that the query parser gives", () => {
    for (const query of ["Hello WORLD", "\"The Plan\" caf\u00e9 cafe\u0301", "a  b", "x".repeat(500), Array.from({ length: 20 }, (_, i) => `t${i}`).join(" "), "\u0130stanbul"]) {
      expect(codeOf(() => parseOperation("whatsapp", "search_messages", { op: "search", filter: { terms: parseQuery(query), chats: [CHAT], limit: 1 } })), query).toBe("none");
    }
  });

  it("refuses an expired deadline and one that is too far away", () => {
    const [, read] = OPERATIONS[3]!;
    const [, text] = OPERATIONS[7]!;
    expect(codeOf(() => remainingMs(read, 1_000, 1_000))).toBe("DEADLINE_EXCEEDED");
    expect(remainingMs(read, 6_000, 1_000)).toBe(5_000);
    expect(remainingMs(read, 21_000, 1_000)).toBe(15_000);
    expect(codeOf(() => remainingMs(read, 21_001, 1_000))).toBe("INVALID_REQUEST");
    expect(remainingMs(text, 141_000, 1_000)).toBe(135_000);
    expect(codeOf(() => remainingMs(text, 141_001, 1_000))).toBe("INVALID_REQUEST");
  });

  it("refuses a result outside its request", () => {
    const read: WhatsAppOperation = { op: "read", chat: CHAT, range: { limit: 1 } };
    const search: WhatsAppOperation = { op: "search", filter: { terms: ["a"], chats: [CHAT], limit: 1 } };
    const since: WhatsAppOperation = { op: "since", time: AT, includeArchived: false, perChat: 1, chats: [CHAT] };
    const foreign = message({ uri: `${OTHER}/msg/A1`, chat: OTHER });
    const entry = (extra: object = {}) => ({ chat: chat(), count: 1, firstAt: AT, lastAt: AT, messages: [message()], ...extra });
    const bad: Array<[WhatsAppOperation, unknown]> = [
      [read, [foreign]], [read, [message(), message()]], [read, [message({ uri: `${OTHER}/msg/A1` })]], [read, [message({ secret: 1 })]],
      [search, [foreign]], [search, [message(), message()]],
      [since, [entry({ chat: chat({ uri: OTHER }), messages: [] })]], [since, [entry({ messages: [foreign] })]], [since, [entry({ count: 0 })]], [since, [entry({ chat: chat({ archived: true }) })]], [since, [entry(), entry()]],
      [{ op: "listChats", includeArchived: false }, [chat({ archived: true })]], [{ op: "listChats", includeArchived: true }, [chat(), chat()]], [{ op: "listChats", includeArchived: true }, [chat({ kind: "email" })]],
    ];
    for (const [args, result] of bad) expect(codeOf(() => validateWhatsAppResult(args, result)), JSON.stringify(result)).toBe("PROTOCOL_ERROR");
  });

  it("refuses a message result over its byte limit", () => {
    const read: WhatsAppOperation = { op: "read", chat: CHAT, range: { limit: 1 } };
    const empty = utf8Bytes(JSON.stringify([message({ text: "" })]));
    const euros = Math.floor((BRIDGE_LIMITS.maxResultBytes - empty) / 3);
    expect(codeOf(() => validateWhatsAppResult(read, [message({ text: "\u20ac".repeat(euros) })]))).toBe("none");
    expect(codeOf(() => validateWhatsAppResult(read, [message({ text: "\u20ac".repeat(euros + 1) })]))).toBe("PAYLOAD_TOO_LARGE");
  });

  it("refuses invalid base64, a wrong size, a wrong type and the wrong format", () => {
    for (const [data, size] of [["", 0], ["YQ==", 1], ["YWI=", 2], ["YWJj", 3]] as const) expect(base64Size(data)).toBe(size);
    for (const data of ["YQ", "YQ=", "Y===", "YR==", "YWJ=", "YW J", "YWJ-", "=YWJ"]) expect(base64Size(data), data).toBeNull();
    const args: WhatsAppOperation = { op: "attachment", message: `${CHAT}/msg/A1`, item: 1, maxBytes: 3 };
    const ok = { kind: "bytes", name: "a.pdf", type: "application/pdf", size: 3, data: "YWJj" };
    expect(codeOf(() => validateWhatsAppResult(args, ok))).toBe("none");
    for (const change of [{ size: 2 }, { data: "YWJ" }, { type: "application/x-msdownload" }, { type: "text/plain" }, { name: "../a.pdf" }, { path: "/tmp" }]) {
      expect(codeOf(() => validateWhatsAppResult(args, { ...ok, ...change })), JSON.stringify(change)).toBe("PROTOCOL_ERROR");
    }
    expect(codeOf(() => validateWhatsAppResult({ ...args, maxBytes: 2 }, ok))).toBe("PROTOCOL_ERROR");
    expect(codeOf(() => validateWhatsAppResult({ ...args, format: "text" }, ok))).toBe("PROTOCOL_ERROR");
    expect(codeOf(() => validateWhatsAppResult(args, { kind: "too_large", size: 3 }))).toBe("PROTOCOL_ERROR");
  });
});
