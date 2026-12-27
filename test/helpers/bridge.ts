/** Shared parts of the bridge tests. Every name, number and token is synthetic. */
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { BridgeDevice } from "../../src/bridge/local/device.js";
import type { WhatsAppLocal } from "../../src/bridge/local/whatsapp.js";
import type { RequestEnvelope } from "../../src/bridge/validate.js";
import type { ChatRef, Message } from "../../src/messages/types.js";
import { TEXT_DEFAULTS, TRANSCRIBE_DEFAULTS, type TextResult } from "../../src/ports/attachment-text.js";

export const TENANT = `t_${"a".repeat(26)}`;
export const DEVICE_ID = "0123456789abcdef0123456789abcdef";
export const SECRET = "TESTSECRET".padEnd(43, "x");
export const TOKEN = `wdb_${TENANT}.${DEVICE_ID}.${SECRET}`;
export const DEVICE: BridgeDevice = { origin: "https://app.salvorsecurity.com", tenantId: TENANT, deviceId: DEVICE_ID, label: "Test Mac", token: TOKEN };

export const JID = "15551234567@s.whatsapp.net";
export const GROUP_JID = "120363000000000000@g.us";
export const CHAT = `whatsapp://chat/${JID}`;
export const GROUP = `whatsapp://chat/${GROUP_JID}`;
export const AT = "2026-12-26T18:55:00Z";
export const chatRef = (uri: string, name: string): ChatRef => ({ uri, name, kind: uri === GROUP ? "group" : "person", archived: false, lastMessageAt: AT });
export const messageIn = (chat: string, id = "A1", text = "Example message"): Message => ({ uri: `${chat}/msg/${id}`, chat, from: "me", at: AT, text });

export const tempHome = (): string => mkdtempSync(join(tmpdir(), "warden-bridge-"));

/** A reader whose calls the test counts. */
export function fakeWhatsApp(text: TextResult = { status: "ok", chars: 4, truncated: false, text: "text" }) {
  const source = {
    available: vi.fn(async () => true),
    listChats: vi.fn<WhatsAppLocal["source"]["listChats"]>(async () => [chatRef(CHAT, "Robin"), chatRef(GROUP, "Garden club")]),
    search: vi.fn<WhatsAppLocal["source"]["search"]>(async (f) => (f.chats ?? []).map((chat) => messageIn(chat))),
    read: vi.fn<WhatsAppLocal["source"]["read"]>(async (chat) => [messageIn(chat)]),
    since: vi.fn<WhatsAppLocal["source"]["since"]>(async (_time, o) => (o.chats ?? []).map((chat) => ({ chat: chatRef(chat, "Robin"), count: 1, firstAt: AT, lastAt: AT, messages: [messageIn(chat)] }))),
    attachment: vi.fn<NonNullable<WhatsAppLocal["source"]["attachment"]>>(async () => ({ name: "example.pdf", type: "", size: 3, data: Buffer.from("abc") })),
  };
  const extract = vi.fn<WhatsAppLocal["text"]["extract"]>(async () => text);
  const transcribe = vi.fn<WhatsAppLocal["text"]["transcribe"]>(async () => text);
  const local: WhatsAppLocal = { source, text: { extract, transcribe }, textLimits: TEXT_DEFAULTS, transcribe: TRANSCRIBE_DEFAULTS };
  /** The number of calls that reached the reader or an extractor. */
  const touched = () => [...Object.values(source), extract, transcribe].reduce((sum, f) => sum + f.mock.calls.length, 0);
  return { local, source, extract, transcribe, touched };
}

export const requestOf = (tool: string, args: Record<string, unknown>, ms = 10_000): RequestEnvelope =>
  ({ id: randomBytes(16).toString("hex"), provider: "whatsapp", tool, args, deadlineMs: Date.now() + ms });

export const ARGS = {
  listChats: { op: "listChats", includeArchived: true },
  read: { op: "read", chat: CHAT, range: { limit: 10 } },
  search: { op: "search", filter: { terms: ["example"], chats: [CHAT, GROUP], limit: 10 } },
  since: { op: "since", time: "2026-12-26T00:00:00Z", includeArchived: true, perChat: 5, chats: [CHAT, GROUP] },
  attachment: { op: "attachment", message: `${CHAT}/msg/A1`, item: 4, maxBytes: 524_288 },
};
export const CALLS: Array<[tool: string, args: Record<string, unknown>]> = [
  ["get_messages", ARGS.listChats], ["get_messages", ARGS.read], ["search_messages", ARGS.search], ["message_digest", ARGS.since], ["get_attachment", ARGS.attachment],
];
