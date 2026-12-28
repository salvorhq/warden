/**
 * The WhatsApp side of the local bridge. It reads through the existing warden-whatsapp-reader only, and it extracts the
 * text of an attachment on this Mac. It never opens the WhatsApp database.
 */
import { isAudioType, mediaType, safeWhatsAppName } from "../../attachments.js";
import { localAttachmentText } from "../../extract/local.js";
import type { MessageSource } from "../../messages/types.js";
import { socketTransport, WhatsAppSource } from "../../messages/whatsapp.js";
import type { AttachmentText, TextLimits, TextResult, TranscribeConfig } from "../../ports/attachment-text.js";
import { BRIDGE_LIMITS, BRIDGE_TIMEOUTS, BridgeError } from "../protocol.js";
import { utf8Bytes } from "../validate.js";
import type { AttachmentArgs, WireAttachment } from "../whatsapp-contract.js";

export interface WhatsAppLocal {
  source: Pick<MessageSource, "available" | "listChats" | "search" | "read" | "since" | "attachment">;
  text: Pick<AttachmentText<unknown>, "extract" | "transcribe">;
  textLimits: TextLimits;
  transcribe: TranscribeConfig;
  /** False when the owner did not set up the reader on this Mac. The bridge then does not announce WhatsApp beside Beeper. Default: true. */
  setUp?(): boolean;
}

/** The reader behind its Unix socket, and the sandboxed extractor and transcriber of this Mac. */
export function localWhatsApp(socket: string, limits: Pick<WhatsAppLocal, "textLimits" | "transcribe">): WhatsAppLocal {
  return { source: new WhatsAppSource(socketTransport(socket)), text: localAttachmentText(), ...limits };
}

/**
 * `left`: the milliseconds until the deadline of the request, by a monotonic clock. `check` throws after a stop or after
 * the deadline, also when the timer of the deadline is late. `within` moves the deadline forward to at most `total`
 * milliseconds after the request arrived, for the rest of the request. `room`: the bytes that stay free in one message of the
 * handshake beside the complete response with this result. `maxAttachmentBytes`: the limit of the handshake.
 */
export interface OperationRun { signal: AbortSignal; left(): number; check(): void; within(total: number): void; room(result: WireAttachment): number; maxAttachmentBytes: number }

/** The most bytes of a text, also when the message has more room: Hosted Warden puts the text into its own, larger answer. */
const TEXT_BYTES = BRIDGE_LIMITS.maxMessageBytes - 8_192;

export async function readAttachment(local: WhatsAppLocal, args: AttachmentArgs, run: OperationRun): Promise<WireAttachment> {
  const maxBytes = Math.min(args.maxBytes, run.maxAttachmentBytes, BRIDGE_LIMITS.maxAttachmentBytes);
  const file = await local.source.attachment?.(args.message, args.item, maxBytes) ?? null;
  run.check();
  if (!file) return { kind: "missing" };
  // The count of the bytes that arrived decides, not the size that the reader names.
  const size = "tooLarge" in file ? file.tooLarge : file.data.length;
  if ("tooLarge" in file || size > maxBytes) {
    // The request asked for more than the handshake permits, and the file is between the two limits. "too_large" would
    // say that the file is over the limit of the request, which is not true.
    if (size <= args.maxBytes) throw new BridgeError("ATTACHMENT_TOO_LARGE");
    return { kind: "too_large", size };
  }
  const type = mediaType(file.name, file.type);
  if (!type) return { kind: "missing" };
  const base = { name: safeWhatsAppName(file.name), type, size: file.data.length };
  if (args.format !== "text") return { kind: "bytes", ...base, data: file.data.toString("base64") };
  const audio = isAudioType(type);
  // A document has a shorter limit than a voice note, and only the read tells the type. The limit counts from the arrival of
  // the request, so it includes the check of the reader, the read, the wait for a free extractor and the answer.
  if (!audio) run.within(BRIDGE_TIMEOUTS.textMs);
  const left = run.left();
  const result = audio
    ? await local.text.transcribe(type, file.data, { ...local.transcribe, timeoutMs: Math.min(local.transcribe.timeoutMs, left) }, local.textLimits.maxChars, { signal: run.signal })
    : await local.text.extract(type, file.data, { ...local.textLimits, timeoutMs: Math.min(local.textLimits.timeoutMs, left) }, { signal: run.signal });
  run.check();
  // The response with an empty text and the longest count. Its two quotes are in the size of the text too.
  const free = run.room({ kind: "text", ...base, text: { status: "ok", chars: result.text?.length ?? 0, truncated: false, text: "" } }) + 2;
  return { kind: "text", ...base, text: fitText(result, Math.min(free, TEXT_BYTES)) };
}

/** The text without broken characters, cut to the largest start that fits one message. */
export function fitText(result: TextResult, maxBytes = TEXT_BYTES): TextResult {
  if (result.status !== "ok") return { status: result.status, chars: 0, truncated: false };
  const text = (result.text ?? "").toWellFormed();
  const size = (value: string) => utf8Bytes(JSON.stringify(value));
  if (size(text) <= maxBytes) return { status: "ok", chars: text.length, truncated: result.truncated, text };
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (size(text.slice(0, middle)) <= maxBytes) low = middle; else high = middle - 1;
  }
  // Do not leave half of a surrogate pair at the end.
  const cut = /[\ud800-\udbff]$/.test(text.slice(0, low)) ? text.slice(0, low - 1) : text.slice(0, low);
  return { status: "ok", chars: cut.length, truncated: true, text: cut };
}
