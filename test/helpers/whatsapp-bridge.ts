/**
 * A paired Mac for the hosted tests: the HostedWhatsAppBridge port over fictional chats, with a marker in every field
 * that comes from WhatsApp. `calls` names each read, so a test can prove that a refused request reads nothing.
 */
import type { BridgeAttachmentText, HostedWhatsAppBridge } from "../../src/hosted-entry.js";
import type { ChatRef, Message, MessageSource } from "../../src/messages/types.js";

export const DEVICE = "a".repeat(32);
export const OTHER_DEVICE = "b".repeat(32);
export const JID = "15550100001@s.whatsapp.net";
export const CHAT = `whatsapp://chat/${JID}`;
export const OTHER_CHAT = "whatsapp://chat/15550100002@s.whatsapp.net";
/** Every value that comes from WhatsApp. None of them may stay in the hosted database. */
export const MARKERS = {
  chat: "Zephyrine Quillfeather", other: "Bartholomew Oxenwhistle", sender: "Marigold Tumbleweed", text: "the xylograph is behind the persimmon tree",
  file: "persimmon-survey.pdf", bytes: "%PDF-1.4 fictional kumquat bytes", extracted: "extracted wolframite paragraph", detail: "reader failure at vermilion shelf",
};
const AT = "2026-12-15T10:00:00.000Z";
export const PDF = Buffer.from(MARKERS.bytes);

export class FakeBridge implements HostedWhatsAppBridge {
  deviceId = DEVICE;
  maxAttachmentBytes = 524_288;
  isPaired = true;
  isCurrent = true;
  calls: string[] = [];
  /** The error of each read. */
  failure: Error | null = null;
  /** Runs inside each read, before its answer. */
  during: (call: string) => void = () => {};
  text = MARKERS.text;
  file: { name: string; type: string; size: number; data: Buffer } | { tooLarge: number } | null = { name: MARKERS.file, type: "application/pdf", size: PDF.length, data: PDF };
  made: BridgeAttachmentText = { name: MARKERS.file, type: "application/pdf", size: PDF.length, text: { status: "ok", chars: MARKERS.extracted.length, truncated: false, text: MARKERS.extracted } };
  readonly source: MessageSource;

  constructor() {
    const chats = (): ChatRef[] => [
      { uri: CHAT, name: MARKERS.chat, kind: "person", archived: false, lastMessageAt: AT },
      { uri: OTHER_CHAT, name: MARKERS.other, kind: "person", archived: false, lastMessageAt: AT },
    ];
    const message = (chat: string): Message => ({ uri: `${chat}/msg/M1`, chat, from: MARKERS.sender, at: AT, text: this.text,
      attachments: [{ item: 7, name: MARKERS.file, type: "application/pdf", size: PDF.length }] });
    this.source = {
      name: "whatsapp",
      available: () => this.answer("available", () => true),
      listChats: () => this.answer("listChats", chats),
      resolveChat: () => this.answer("resolveChat", chats),
      search: (f) => this.answer("search", () => (f.chats ?? []).map(message)),
      countMatches: () => this.answer("countMatches", () => []),
      read: (chat) => this.answer(`read ${chat}`, () => [message(chat)]),
      since: (_time, o) => this.answer("since", () => (o.chats ?? []).map((uri) => ({ chat: chats().find((c) => c.uri === uri)!, count: 1, firstAt: AT, lastAt: AT, messages: [message(uri)] }))),
      attachment: (_message, _item, maxBytes) => this.answer(`attachment ${maxBytes}`, () => this.file),
    };
  }
  paired(): boolean { return this.isPaired; }
  current(): boolean { return this.isCurrent; }
  attachmentText(_message: string, _item: number, maxBytes: number): Promise<BridgeAttachmentText> { return this.answer(`text ${maxBytes}`, () => this.made); }
  /** The reads of message data and of files. The chat list serves the approval flow. */
  get dataCalls(): string[] { return this.calls.filter((call) => call !== "listChats" && call !== "available"); }

  private async answer<T>(call: string, value: () => T): Promise<T> {
    this.calls.push(call);
    if (this.failure) throw this.failure;
    this.during(call);
    return value();
  }
}
