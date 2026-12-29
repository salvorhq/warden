/** The Beeper contract of the bridge and the negotiation of the providers. Both sides use these validators. */
import { describe, expect, it } from "vitest";
import { BEEPER_CAPABILITY, BEEPER_READ_TOOLS, type BeeperListChatsArgs, type BeeperMessage, type BeeperOperation, type BeeperReadArgs, type BeeperSearchArgs } from "../src/bridge/beeper-contract.js";
import { BRIDGE_LIMITS, BridgeError, type BridgeErrorCode } from "../src/bridge/protocol.js";
import { announcedCapabilities, BRIDGE_PROVIDERS, encodeRequest, maxDurationMs, parseBeeperOperation, parseCapabilities, parseOperation, utf8Bytes, validateBeeperResult } from "../src/bridge/validate.js";
import { WHATSAPP_CAPABILITY } from "../src/bridge/whatsapp-contract.js";
import * as hosted from "../src/hosted-entry.js";
import { BRIDGE_KIM as KIM, MERGED, SAM, SECRET, TEAM } from "./helpers/fake-beeper.js";

const codeOf = (work: () => unknown): BridgeErrorCode | "none" => {
  try { work(); return "none"; } catch (error) { if (error instanceof BridgeError) return error.code; throw error; }
};
const AT = "2026-12-20T09:00:00.000Z";
const chat = (change: object = {}) => ({ uri: SAM, network: "Telegram", title: "Sam", kind: "person", participants: ["Sam"], participantCount: 2, lastActivityAt: AT, ...change });
const message = (change: object = {}) => ({ chat: SAM, chatTitle: "Sam", from: "Sam", fromOwner: false, at: AT, text: "Lunch?", textTruncated: false, type: "TEXT", attachments: 0, ...change });
const LIST: BeeperListChatsArgs = { op: "listChats", accounts: ["telegram"], denyChats: [TEAM], limit: 2 };
const SEARCH: BeeperSearchArgs = { op: "search", accounts: ["telegram"], denyChats: [TEAM], query: "lunch", limit: 2 };
const READ: BeeperReadArgs = { op: "read", chat: SAM, limit: 2 };
const OPERATIONS: Array<[string, BeeperOperation]> = [
  ["beeper_list_chats", { op: "listAccounts" }], ["beeper_list_chats", LIST], ["beeper_list_chats", { ...LIST, query: "Sam", cursor: "abc_-1" }],
  ["beeper_search_messages", { op: "listAccounts" }], ["beeper_search_messages", { op: "getChat", chat: SAM }], ["beeper_search_messages", { ...SEARCH, chat: SAM, after: AT, before: AT }],
  ["beeper_read_messages", { op: "getChat", chat: SAM }], ["beeper_read_messages", READ],
];

describe("the Beeper operations", () => {
  it("accepts each operation of the three read tools, and encodes it", () => {
    expect(BEEPER_READ_TOOLS).toEqual(["beeper_list_chats", "beeper_search_messages", "beeper_read_messages"]);
    for (const [tool, args] of OPERATIONS) {
      expect(parseBeeperOperation(tool, args)).toEqual({ tool, args });
      const text = encodeRequest({ id: "0".repeat(32), provider: "beeper", tool, args, deadlineMs: 1 } as Parameters<typeof encodeRequest>[0]);
      expect(JSON.parse(text)).toMatchObject({ provider: "beeper", tool, args });
      expect(maxDurationMs(args)).toBe(15_000);
    }
  });

  it.each([
    ["a send", "beeper_send_message", { op: "send", chat: SAM, text: "x" }], ["a draft", "beeper_create_draft", { op: "draft", chat: SAM, text: "x" }],
    ["a send below a read tool", "beeper_read_messages", { op: "send", chat: SAM, text: "x" }], ["an attachment", "beeper_read_messages", { op: "attachment", chat: SAM, item: 1 }],
    ["a new chat", "beeper_list_chats", { op: "createChat", account: "telegram" }], ["a wrong pair", "beeper_list_chats", READ], ["a WhatsApp tool", "get_messages", { op: "listChats", includeArchived: true }],
    ["a method name", "beeper_list_chats", { op: "constructor" }], ["no operation", "beeper_list_chats", null],
  ])("forbids %s", (_name, tool, args) => {
    expect(codeOf(() => parseBeeperOperation(tool, args))).toBe("FORBIDDEN_OPERATION");
    expect(codeOf(() => encodeRequest({ id: "0".repeat(32), provider: "beeper", tool, args, deadlineMs: 1 } as never))).toBe("FORBIDDEN_OPERATION");
  });

  it("keeps the WhatsApp parser for WhatsApp only", () => {
    expect(codeOf(() => parseOperation("beeper", "beeper_read_messages", READ))).toBe("FORBIDDEN_OPERATION");
    expect(codeOf(() => parseOperation("whatsapp", "beeper_read_messages", READ))).toBe("FORBIDDEN_OPERATION");
  });

  it.each<[string, object]>([
    ["an unknown field", { ...LIST, text: "x" }], ["no accounts field", { op: "listChats", denyChats: [], limit: 1 }], ["no deny field", { op: "listChats", accounts: [], limit: 1 }],
    ["two equal accounts", { ...LIST, accounts: ["a", "a"] }], ["a bad account", { ...LIST, accounts: ["a\nb"] }], ["a deny that is not a chat", { ...LIST, denyChats: ["beeper:account:telegram"] }],
    ["a WhatsApp deny", { ...LIST, denyChats: ["whatsapp://chat/15551234567@s.whatsapp.net"] }], ["no limit", { op: "listChats", accounts: [], denyChats: [] }], ["a high limit", { ...LIST, limit: 101 }],
    ["an empty query", { ...LIST, query: " " }], ["a bad cursor", { ...LIST, cursor: "a b" }], ["a long cursor", { ...LIST, cursor: "a".repeat(4_001) }],
  ])("refuses a list with %s", (_name, args) => { expect(codeOf(() => parseBeeperOperation("beeper_list_chats", args))).toBe("INVALID_REQUEST"); });

  it.each<[string, object]>([
    ["a chat of another account", { ...SEARCH, chat: KIM }], ["a chat that is not a URI", { ...SEARCH, chat: "Sam" }], ["a chat with a bad code", { ...SEARCH, chat: "beeper:chat:telegram:%ZZ" }], ["a local time", { ...SEARCH, after: "2026-12-20T09:00:00" }], ["an end before the start", { ...SEARCH, after: "2026-12-21T00:00:00Z", before: AT }],
    ["no query", { op: "search", accounts: ["telegram"], denyChats: [], limit: 1 }], ["a high limit", { ...SEARCH, limit: 51 }],
  ])("refuses a search with %s", (_name, args) => { expect(codeOf(() => parseBeeperOperation("beeper_search_messages", args))).toBe("INVALID_REQUEST"); });
});

describe("the Beeper results", () => {
  it("accepts a result that answers its request", () => {
    expect(validateBeeperResult({ op: "listAccounts" }, [{ account: "telegram", network: "Telegram" }])).toHaveLength(1);
    expect(validateBeeperResult(LIST, { chats: [chat()], next: "abc" })).toEqual({ chats: [chat()], next: "abc" });
    expect(validateBeeperResult({ op: "getChat", chat: SAM }, chat())).toEqual(chat());
    expect(validateBeeperResult(SEARCH, { messages: [message(), message({ text: null, at: null, type: null })], next: null }).messages).toHaveLength(2);
    expect(validateBeeperResult(READ, { messages: [message()], next: null }).messages).toHaveLength(1);
  });

  it.each<[string, BeeperOperation, unknown]>([
    ["a chat of an account outside the scope", LIST, { chats: [chat({ uri: SECRET })], next: null }], ["a denied chat", LIST, { chats: [chat({ uri: TEAM })], next: null }],
    ["a chat two times", LIST, { chats: [chat(), chat()], next: null }], ["too many chats", { ...LIST, limit: 1 }, { chats: [chat(), chat({ uri: MERGED })], next: null }],
    ["a draft", LIST, { chats: [chat({ draft: "x" })], next: null }], ["a preview", LIST, { chats: [chat({ preview: "x" })], next: null }],
    ["another chat", { op: "getChat", chat: SAM }, chat({ uri: TEAM })], ["a message of a denied chat", SEARCH, { messages: [message({ chat: TEAM })], next: null }],
    ["a message of another account", SEARCH, { messages: [message({ chat: KIM })], next: null }], ["a message outside the one chat", { ...SEARCH, denyChats: [], chat: SAM }, { messages: [message({ chat: TEAM })], next: null }],
    ["a message of another chat in a read", READ, { messages: [message({ chat: TEAM })], next: null }], ["too many messages", READ, { messages: [message(), message(), message()], next: null }],
    ["a file path", READ, { messages: [message({ srcURL: "file:///x" })], next: null }], ["a long text", READ, { messages: [message({ text: "x".repeat(4_001) })], next: null }], ["a bad cursor", READ, { messages: [], next: "a b" }],
  ])("refuses %s", (_name, args, result) => { expect(codeOf(() => validateBeeperResult(args, result))).toBe("PROTOCOL_ERROR"); });

  it("refuses a result over the byte limit", () => {
    const messages = Array.from({ length: 50 }, () => message({ text: "\u4e2d".repeat(4_000) })) as BeeperMessage[];
    expect(utf8Bytes(JSON.stringify(messages))).toBeGreaterThan(BRIDGE_LIMITS.maxResultBytes);
    expect(codeOf(() => validateBeeperResult({ ...READ, limit: 50 }, { messages, next: null }))).toBe("PAYLOAD_TOO_LARGE");
  });
});

describe("the negotiation of the providers", () => {
  const served = { ...BEEPER_CAPABILITY, connection: "a".repeat(32) };
  const both = [WHATSAPP_CAPABILITY, served];
  it("accepts WhatsApp, Beeper, both or none, each one complete and read-only", () => {
    for (const list of [[], [WHATSAPP_CAPABILITY], [served], both]) expect(parseCapabilities(list)).toEqual(list);
    for (const change of [{ readOnly: false }, { version: 1 }, { connection: undefined }, { connection: "a" }, { tools: BEEPER_READ_TOOLS.slice(1) }, { tools: [...BEEPER_READ_TOOLS, "beeper_send_message"] }, { tools: WHATSAPP_CAPABILITY.tools }])
      expect(codeOf(() => parseCapabilities([{ ...served, ...change }]))).toBe("PROTOCOL_ERROR");
    expect(codeOf(() => parseCapabilities([served, served]))).toBe("PROTOCOL_ERROR");
    expect(codeOf(() => parseCapabilities([{ ...WHATSAPP_CAPABILITY, connection: served.connection }]))).toBe("PROTOCOL_ERROR");
  });

  it("announces Beeper only to a server that names this version of it, and WhatsApp to every server", () => {
    expect(BRIDGE_PROVIDERS).toBe("whatsapp/1,beeper/2");
    expect(announcedCapabilities(both, BRIDGE_PROVIDERS)).toEqual(both);
    expect(announcedCapabilities(both, " beeper/2 , later/3")).toEqual(both);
    for (const offer of [undefined, "", "whatsapp/1", "beeper/1", "beeper", "xbeeper/2"]) expect(announcedCapabilities(both, offer), String(offer)).toEqual([WHATSAPP_CAPABILITY]);
  });

  it("gives an empty list only for a Mac that serves nothing, and only to a server that accepts it", () => {
    expect(announcedCapabilities([], BRIDGE_PROVIDERS)).toEqual([]);
    for (const offer of [undefined, "whatsapp/1", "whatsapp/1,beeper/1"]) for (const available of [[], [served]]) expect(announcedCapabilities(available, offer), String(offer)).toBeNull();
  });
});

describe("the hosted entry", () => {
  it("exports the portable contract and loads no local part", async () => {
    for (const name of ["BEEPER_CAPABILITY", "BEEPER_READ_TOOLS", "BEEPER_TOOL_OPERATIONS", "BEEPER_LIMITS", "BRIDGE_PROVIDERS", "BRIDGE_PROVIDERS_HEADER", "parseBeeperOperation", "validateBeeperResult",
      "ALL_BEEPER", "beeperAccountUri", "beeperChatUri", "parseBeeperAccount", "parseBeeperChat", "isBeeperId", "isBeeperResource"]) expect(hosted, name).toHaveProperty(name);
    const { checkGraph } = await import(new URL("../scripts/check-hosted-imports.mjs", import.meta.url).href) as { checkGraph(entries: string[], o: object): { files: string[]; findings: unknown[] } };
    const { files, findings } = checkGraph(["src/hosted-entry.ts"], { checkFetch: false, transportDefaults: [] });
    expect(findings).toEqual([]);
    expect(files).toContain("src/bridge/beeper-contract.ts");
    expect(files.filter((file) => file.startsWith("src/bridge/local/"))).toEqual([]);
  });
});
