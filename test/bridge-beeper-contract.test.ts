/** The Beeper contract of the bridge and the negotiation of the providers. Both sides use these validators. */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sha256 } from "../src/beeper/text.js";
import { BEEPER_CAPABILITY, BEEPER_READ_TOOLS, BEEPER_WRITE_CAPABILITY, beeperWriteContentHash, draftFingerprint, hasBeeperWrites, participantsHash, type BeeperListChatsArgs, type BeeperMessage, type BeeperOperation, type BeeperReadArgs, type BeeperSearchArgs, type BeeperWriteOperation } from "../src/bridge/beeper-contract.js";
import { BRIDGE_LIMITS, BridgeError, type BridgeErrorCode } from "../src/bridge/protocol.js";
import { sha256Hex } from "../src/bridge/sha256.js";
import { announcedCapabilities, BRIDGE_PROVIDERS, checkBeeperAuthorization, encodeRequest, maxDurationMs, parseBeeperOperation, parseCapabilities, parseOperation, utf8Bytes, validateBeeperResult } from "../src/bridge/validate.js";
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
    expect(BRIDGE_PROVIDERS).toBe("whatsapp/1,beeper/2,beeper/3");
    expect(announcedCapabilities(both, BRIDGE_PROVIDERS)).toEqual(both);
    expect(announcedCapabilities(both, " beeper/2 , later/4")).toEqual(both);
    for (const offer of [undefined, "", "whatsapp/1", "beeper/1", "beeper", "xbeeper/2"]) expect(announcedCapabilities(both, offer), String(offer)).toEqual([WHATSAPP_CAPABILITY]);
  });

  it("announces the writes to a server that names beeper/3, and only the reads to one that names beeper/2", () => {
    const writes = { ...BEEPER_WRITE_CAPABILITY, connection: served.connection };
    const all = [WHATSAPP_CAPABILITY, writes];
    expect(parseCapabilities(all)).toEqual(all);
    for (const offer of [BRIDGE_PROVIDERS, "beeper/3", "beeper/3,beeper/2"]) expect(announcedCapabilities(all, offer), offer).toEqual(all);
    expect(announcedCapabilities(all, "whatsapp/1,beeper/2")).toEqual(both);
    for (const offer of [undefined, "whatsapp/1", "beeper/4"]) expect(announcedCapabilities(all, offer)).toEqual([WHATSAPP_CAPABILITY]);
    expect(announcedCapabilities([], "beeper/3")).toEqual([]);
    expect([hasBeeperWrites(all), hasBeeperWrites(both), hasBeeperWrites([])]).toEqual([true, false, false]);
    for (const change of [{ readOnly: true }, { version: 2 }, { version: 4 }, { connection: undefined }, { tools: BEEPER_READ_TOOLS }]) expect(codeOf(() => parseCapabilities([{ ...writes, ...change }]))).toBe("PROTOCOL_ERROR");
    expect(codeOf(() => parseCapabilities([served, writes]))).toBe("PROTOCOL_ERROR");
  });

  it("gives an empty list only for a Mac that serves nothing, and only to a server that accepts it", () => {
    expect(announcedCapabilities([], BRIDGE_PROVIDERS)).toEqual([]);
    for (const offer of [undefined, "whatsapp/1", "whatsapp/1,beeper/1"]) for (const available of [[], [served]]) expect(announcedCapabilities(available, offer), String(offer)).toBeNull();
  });
});

describe("the Beeper writes", () => {
  const PEOPLE = [{ id: "@me", self: true }, { id: "@sam", self: false }];
  const HASH = "a".repeat(64);
  const END = "2026-12-20T10:00:00.000Z";
  const owner = { kind: "owner_approved", approvalId: "apr-1", contentHash: HASH, expiresAt: END } as const;
  const base = { requestId: "req-1", chat: SAM, text: "Lunch?", authorization: owner };
  const WRITES: Array<[string, BeeperWriteOperation]> = [["beeper_create_draft", { op: "createDraft", ...base }], ["beeper_create_draft", { op: "createDraft", ...base, authorization: { kind: "draft_policy", requestId: "req-1", contentHash: HASH, expiresAt: END } }],
    ["beeper_send_draft", { op: "sendDraft", ...base, participantsHash: HASH, draftFingerprint: HASH }], ["beeper_send_message", { op: "sendMessage", ...base, participantsHash: HASH }]];

  it("computes SHA-256 as Node does", () => {
    for (const text of ["", "abc", ...Array.from({ length: 200 }, (_, i) => "x".repeat(i)), "\u4e2d\u{1f600}\ud800".repeat(700), "y".repeat(100_000)]) expect(sha256Hex(text)).toBe(createHash("sha256").update(text).digest("hex"));
    expect(draftFingerprint("Lunch?")).toBe(sha256("Lunch?"));
  });

  it("hashes the people in any order, and sees another person and another owner", () => {
    const hash = participantsHash(PEOPLE);
    expect(participantsHash(PEOPLE.toReversed())).toBe(hash);
    expect(participantsHash(PEOPLE.map((p) => ({ name: "x", ...p })))).toBe(hash);
    for (const other of [[], PEOPLE.slice(1), [...PEOPLE, PEOPLE[1]!], PEOPLE.map((p) => ({ ...p, self: !p.self })), [{ id: "@me", self: true }, { id: "@kim", self: false }]]) expect(participantsHash(other)).not.toBe(hash);
  });

  // Warden Cloud and an earlier Mac must get the same values, so a change of the form is a new version of the capability.
  it("keeps the form of the hashes", () => {
    expect(participantsHash(PEOPLE)).toBe(sha256(JSON.stringify(["warden-beeper-people-1", ['["@me",true]', '["@sam",false]']])));
    const p = { chat: SAM, text: "Lunch?", participantsHash: "p", draftFingerprint: "d" };
    expect(beeperWriteContentHash({ op: "createDraft", ...p })).toBe(sha256(JSON.stringify(["warden-beeper-write-1", "createDraft", SAM, "Lunch?", null, null])));
    expect(beeperWriteContentHash({ op: "sendMessage", ...p })).toBe(sha256(JSON.stringify(["warden-beeper-write-1", "sendMessage", SAM, "Lunch?", "p", null])));
    expect(beeperWriteContentHash({ op: "sendDraft", ...p })).toBe(sha256(JSON.stringify(["warden-beeper-write-1", "sendDraft", SAM, "Lunch?", "p", "d"])));
  });

  it("accepts and encodes each write, with getChat for each write tool", () => {
    for (const [tool, args] of WRITES) {
      expect(parseBeeperOperation(tool, args)).toEqual({ tool, args });
      expect(JSON.parse(encodeRequest({ id: "0".repeat(32), provider: "beeper", tool, args, deadlineMs: 1 } as Parameters<typeof encodeRequest>[0]))).toMatchObject({ tool, args });
      expect(parseBeeperOperation(tool, { op: "getChat", chat: SAM }).tool).toBe(tool);
      expect(codeOf(() => parseBeeperOperation("beeper_read_messages", args))).toBe("FORBIDDEN_OPERATION");
    }
    expect(codeOf(() => parseBeeperOperation("beeper_send_message", WRITES[2]![1]))).toBe("FORBIDDEN_OPERATION");
  });

  it.each<[string, object]>([["an unknown field", { clear: true }], ["an empty text", { text: " " }], ["a hidden character", { text: "a\u200bb" }], ["a Windows line break", { text: "a\r\nb" }], ["a long text", { text: "x".repeat(10_001) }],
    ["no request ID", { requestId: "" }], ["a long request ID", { requestId: "x".repeat(201) }], ["a chat that is not a URI", { chat: "Sam" }], ["a bad people hash", { participantsHash: "A".repeat(64) }], ["a hash that is not one", { authorization: { ...owner, contentHash: "x" } }],
    ["a local time", { authorization: { ...owner, expiresAt: "2026-12-20T10:00:00" } }]])("refuses a send with %s", (_name, change) => {
    expect(codeOf(() => parseBeeperOperation("beeper_send_message", { ...WRITES[3]![1], ...change }))).toBe("INVALID_REQUEST");
  });

  it("checks the authorization against the write and the clock", () => {
    const now = Date.parse(END);
    for (const [, args] of WRITES) {
      const good = { ...args, authorization: { ...args.authorization, contentHash: beeperWriteContentHash(args) } } as BeeperWriteOperation;
      expect(codeOf(() => checkBeeperAuthorization(args, now))).toBe("CONTENT_HASH_MISMATCH");
      expect(codeOf(() => checkBeeperAuthorization(good, now - 1))).toBe("none");
      // The end is strict. The clock tolerance of a deadline does not count here.
      for (const late of [0, 1, BRIDGE_LIMITS.deadlineSkewMs - 1]) expect(codeOf(() => checkBeeperAuthorization(good, now + late))).toBe("APPROVAL_EXPIRED");
      if (args.op !== "createDraft") for (const authorization of [undefined, { ...owner, kind: "draft_policy" }, { ...owner, approvalId: "" }])
        expect(codeOf(() => parseBeeperOperation(args.op === "sendDraft" ? "beeper_send_draft" : "beeper_send_message", { ...args, authorization }))).toBe("APPROVAL_REQUIRED");
    }
  });

  it("accepts only results that answer the write", () => {
    const details = (change: object = {}) => ({ ...chat(), people: PEOPLE.map((p) => ({ ...p, name: p.id, named: false, handles: [] })), participantsComplete: true, participantsHash: participantsHash(PEOPLE),
      hasDraft: true, draftFingerprint: HASH, isMerged: false, isReadOnly: false, maxTextChars: null, sameName: null, ...change });
    const [create, , , send] = WRITES.map(([, args]) => args);
    const get = { op: "getChat", chat: SAM } as const;
    expect(validateBeeperResult(get, details())).toEqual(details());
    expect(validateBeeperResult(get, details({ people: [], participantsComplete: false, participantsHash: null, hasDraft: false, draftFingerprint: null }))).toMatchObject({ hasDraft: false });
    for (const bad of [{ participantsHash: HASH }, { participantsHash: null }, { participantsComplete: false }, { hasDraft: false }, { draft: "text" }, { uri: TEAM }, { sameName: "same" }, { sameName: undefined }]) expect(codeOf(() => validateBeeperResult(get, details(bad)))).toBe("PROTOCOL_ERROR");
    for (const sameName of ["distinct", "alike"]) expect(validateBeeperResult(get, details({ sameName }))).toMatchObject({ sameName });
    // The result of beeper/2 has no such field.
    expect(codeOf(() => validateBeeperResult(get, chat({ sameName: null })))).toBe("PROTOCOL_ERROR");
    const receipt = { chat: SAM, accountId: "telegram", hasDraft: true, draftFingerprint: HASH, participantsHash: HASH };
    for (const good of [receipt, { ...receipt, draftFingerprint: null, participantsHash: null }]) expect(validateBeeperResult(create!, good)).toEqual(good);
    for (const bad of [{ ...receipt, hasDraft: false }, { ...receipt, chat: TEAM }, { ...receipt, accountId: "slack" }, { ...receipt, people: [] }, { ...receipt, draftFingerprint: "x" }, details(), chat()])
      expect(codeOf(() => validateBeeperResult(create!, bad))).toBe("PROTOCOL_ERROR");
    expect(validateBeeperResult(send!, { sent: true, chat: SAM, messageId: "p1" })).toMatchObject({ sent: true });
    for (const bad of [{ sent: false }, { chat: TEAM }, { messageId: "" }]) expect(codeOf(() => validateBeeperResult(send!, { sent: true, chat: SAM, messageId: "p1", ...bad }))).toBe("PROTOCOL_ERROR");
  });
});

describe("the hosted Beeper rules", () => {
  const rule = (resource: string, decision: string, operation: string) => () => hosted.checkRuleInput(resource, { agent: "*", decision, operation, note: "" });
  it("permits an Allow for a draft on one exact chat only, and no rule for a send", () => {
    expect(rule(SAM, "allow", "create")()).toMatchObject({ operation: "create", decision: "allow" });
    for (const wide of [hosted.ALL_BEEPER, hosted.beeperAccountUri("telegram")]) {
      expect(rule(wide, "allow", "create")).toThrow(hosted.RuleInputError);
      for (const decision of ["ask", "deny"]) expect(rule(wide, decision, "create")()).toMatchObject({ decision });
    }
    for (const operation of ["send", "sendMessage", "sendDraft", "update", "delete"]) expect(rule(SAM, "allow", operation), operation).toThrow(hosted.RuleInputError);
  });

  it("asks for every send, also with each Allow rule", () => {
    const rows = ["*", "create", "read"].map((operation) => ({ agent: "a", resource: SAM, source: "owner", operation, decision: "allow" }));
    const find = (agent: string, resource: string, _source: string, operation = "*") => rows.find((r) => r.agent === agent && r.resource === resource && r.operation === operation);
    const policy = new hosted.BeeperPolicy({ find, findFor: find, findByResourcePrefix: () => rows } as never, 0.5);
    expect(policy.send("a", "telegram", "!sam:local").kind).toBe("ask");
    expect(policy.decide({ agent: "a", operation: "create", account: "telegram", chat: "!sam:local", purposeFit: 1 }).kind).toBe("allow");
  });
});

describe("the hosted entry", () => {
  it("exports the portable contract and loads no local part", async () => {
    for (const name of ["BEEPER_CAPABILITY", "BEEPER_READ_TOOLS", "BEEPER_TOOL_OPERATIONS", "BEEPER_LIMITS", "BRIDGE_PROVIDERS", "BRIDGE_PROVIDERS_HEADER", "parseBeeperOperation", "validateBeeperResult",
      "ALL_BEEPER", "beeperAccountUri", "beeperChatUri", "parseBeeperAccount", "parseBeeperChat", "isBeeperId", "isBeeperResource",
      "BEEPER_WRITE_CAPABILITY", "BEEPER_WRITE_TOOLS", "hasBeeperWrites", "isBeeperWrite", "isBeeperChatDetails", "draftFingerprint", "participantsHash", "beeperWriteContentHash", "checkBeeperAuthorization", "checkBeeperText", "BeeperPolicy", "checkRuleInput"]) expect(hosted, name).toHaveProperty(name);
    const { checkGraph } = await import(new URL("../scripts/check-hosted-imports.mjs", import.meta.url).href) as { checkGraph(entries: string[], o: object): { files: string[]; findings: unknown[] } };
    const { files, findings } = checkGraph(["src/hosted-entry.ts"], { checkFetch: false, transportDefaults: [] });
    expect(findings).toEqual([]);
    expect(files).toContain("src/bridge/beeper-contract.ts");
    expect(files.filter((file) => file.startsWith("src/bridge/local/"))).toEqual([]);
  });
});
