/**
 * The AttachmentText port (hosted plan v3, section 4.3, item S2): text extraction and transcription for
 * get_attachment with format "text".
 *
 * Self-hosted Warden runs the extractor and whisper.cpp in sandboxed child processes (src/extract/, wired by
 * localAttachmentText() in src/extract/local.ts). A Worker cannot start a process, so a hosted context passes
 * UNAVAILABLE_ATTACHMENT_TEXT, or a later adapter. This file holds the shared types and limits only. It imports no
 * module at run time, so the hosted bundle can load it.
 */

/** get_attachment with format "text". "unavailable" means transcription is not installed on the Mac. */
export type TextStatus = "ok" | "unsupported" | "failed" | "timeout" | "busy" | "unavailable";
export interface TextResult { status: TextStatus; chars: number; truncated: boolean; text?: string }
export interface TextLimits {
  timeoutMs: number; maxMemoryMb: number; maxChars: number;
  /** The most jobs that wait for a free extractor. A job over the cap gets "busy". */
  maxQueue: number;
  /** Run the worker under sandbox-exec. When true and sandbox-exec is missing, the job fails and no worker starts. */
  sandbox: boolean;
}
/** The defaults of attachments.text in the config. */
export const TEXT_DEFAULTS: TextLimits = Object.freeze({ timeoutMs: 15_000, maxMemoryMb: 256, maxChars: 200_000, maxQueue: 8, sandbox: true });
/** attachments.text in the config, as limits. */
export function textLimits(c: { timeout_ms: number; max_memory_mb: number; max_chars: number; max_queue: number; sandbox: boolean }): TextLimits {
  return { timeoutMs: c.timeout_ms, maxMemoryMb: c.max_memory_mb, maxChars: c.max_chars, maxQueue: c.max_queue, sandbox: c.sandbox };
}

/** local transcription with ffmpeg and whisper.cpp. Nothing leaves the Mac. */
export interface TranscribeConfig {
  /** Absolute paths. whisperCli or model null means transcription is not installed. */
  whisperCli: string | null;
  ffmpeg: string;
  model: string | null;
  language: string;
  threads: number;
  timeoutMs: number;
  maxSeconds: number;
  /** The most jobs that wait for the one transcription slot. A job over the cap gets "busy". */
  maxQueue: number;
  sandbox: boolean;
}
/** The defaults of attachments.transcribe in the config. */
export const TRANSCRIBE_DEFAULTS: TranscribeConfig = Object.freeze({
  whisperCli: null, ffmpeg: "/opt/homebrew/bin/ffmpeg", model: null, language: "auto", threads: 4, timeoutMs: 120_000, maxSeconds: 900, maxQueue: 4, sandbox: true,
});

/** What a call of the extractor or the transcriber may pass on. */
export interface AttachmentTextRun { signal?: AbortSignal }

export type ExtractTextFn = (type: string, bytes: Buffer, limits: TextLimits, run: AttachmentTextRun) => Promise<TextResult>;
export type TranscribeFn = (type: string, bytes: Buffer, config: TranscribeConfig, maxChars: number, run: AttachmentTextRun) => Promise<TextResult>;

/**
 * The extractor and the transcriber of one context. `slots` is the per-context state behind them (the job queues).
 * The context exposes it as App.extract, so another context never shares it. A hosted context has none.
 */
export interface AttachmentText<S = undefined> {
  readonly slots: S;
  extract: ExtractTextFn;
  transcribe: TranscribeFn;
}

const unavailable = async (): Promise<TextResult> => ({ status: "unavailable", chars: 0, truncated: false });

/** No extractor and no transcriber: every text request answers "unavailable". No process starts. */
export const UNAVAILABLE_ATTACHMENT_TEXT: AttachmentText = Object.freeze({ slots: undefined, extract: unavailable, transcribe: unavailable });
