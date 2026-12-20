import type { AttachmentText } from "../ports/attachment-text.js";
import { ExtractSlots, extractText } from "./run.js";
import { transcribe, TranscribeSlots } from "./transcribe.js";

/** The job queues of one self-hosted context: two extractor slots and one transcription slot. */
export interface LocalTextSlots { text: ExtractSlots; voice: TranscribeSlots }

/**
 * The self-hosted AttachmentText: the sandboxed extractor and whisper.cpp, in child processes on this Mac.
 * Each call makes new slots, so each context has its own queues (they were module counters before).
 */
export function localAttachmentText(): AttachmentText<LocalTextSlots> {
  const slots: LocalTextSlots = { text: new ExtractSlots(), voice: new TranscribeSlots() };
  return {
    slots,
    extract: (type, bytes, limits, run) => extractText(type, bytes, limits, { ...run, slots: slots.text }),
    transcribe: (type, bytes, config, maxChars, run) => transcribe(type, bytes, config, maxChars, { ...run, slots: slots.voice }),
  };
}
