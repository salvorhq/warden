import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import { randomBytes } from "node:crypto";
import type { AuditLog } from "./audit.js";
import { assertAuthorized, type CallContext } from "./core.js";
import { TEXT_DEFAULTS, TRANSCRIBE_DEFAULTS, UNAVAILABLE_ATTACHMENT_TEXT, type ExtractTextFn, type TextLimits, type TextResult,
  type TranscribeConfig, type TranscribeFn } from "./ports/attachment-text.js";
import type { Operation, SourceName } from "./messages/types.js";

/** one approval covers a message and its attachments. A handle exists only for a delivered message. */
export interface AttachmentOut { id?: string; name: string; type: string; size: number | null }

const DOCUMENT_EXTENSIONS: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  txt: "text/plain",
  csv: "text/csv",
  rtf: "application/rtf",
};
const IMAGE_EXTENSIONS: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
};
const VIDEO_EXTENSIONS: Record<string, string> = {
  mp4: "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v", "3gp": "video/3gpp", webm: "video/webm",
};
/** WhatsApp voice notes and audio files. Email does not list audio. */
const AUDIO_EXTENSIONS: Record<string, string> = {
  opus: "audio/ogg", ogg: "audio/ogg", m4a: "audio/mp4", mp3: "audio/mpeg", aac: "audio/aac", wav: "audio/wav",
};
const AUDIO_TYPES = new Set(Object.values(AUDIO_EXTENSIONS));
const DOCUMENT_MIMES = new Set(Object.values(DOCUMENT_EXTENSIONS).concat("text/rtf"));

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The canonical media type of a document, or null when the file is not a supported document. The extension wins over the sender's label. */
export function documentType(name: string, mime: string): string | null {
  const byName = DOCUMENT_EXTENSIONS[extensionOf(name)];
  if (byName) return byName;
  const label = mime.split(";")[0]!.trim().toLowerCase();
  return DOCUMENT_MIMES.has(label) ? label : null;
}

/** WhatsApp also delivers images, videos and audio. */
export function mediaType(name: string, mime: string): string | null {
  const extension = extensionOf(name);
  return DOCUMENT_EXTENSIONS[extension] ?? IMAGE_EXTENSIONS[extension] ?? VIDEO_EXTENSIONS[extension] ?? AUDIO_EXTENSIONS[extension] ?? documentType(name, mime);
}

/** format "text" on an audio file gives a transcript. */
export function isAudioType(type: string): boolean {
  return AUDIO_TYPES.has(type);
}

/** Names come from third parties. Strip path parts and control characters. */
export function safeName(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  const clean = base.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200);
  return clean || "attachment";
}

export interface HandleInput {
  agent: string;
  requestId: string | null;
  source: SourceName;
  operation: Operation;
  /** "approval": the owner approved the query. "rule": a standing rule allowed the messages. */
  via: "approval" | "rule";
  type: string;
  size: number | null;
  /** Source facts that the fetch needs. Never returned to the agent. */
  locator: Record<string, unknown>;
}
export interface HandleRow extends Omit<HandleInput, "locator"> { id: string; locator: Record<string, unknown>; createdAt: string; expiresAt: string }

/**
 * The email locator of the hosted profile (review B2): identifiers only. `part` is the stable Gmail part (the part ID,
 * else the attachment ID) and `nth` its position among parts with that key. No file name, no participant, no address.
 */
export interface HostedEmailLocator { account: string; message: string; part: string; nth: number }
/** The only keys of a hosted email locator. A hosted AttachmentStore port can refuse a locator with any other key. */
export const HOSTED_EMAIL_LOCATOR_KEYS: readonly string[] = Object.freeze(["account", "message", "part", "nth"]);

/**
 * The type column of a hosted email handle (review round 1, M2): a fixed internal value, never the type that Gmail
 * gives. The fetch takes the type and the size from the current read. The optional parameter "grant" holds the
 * connection ID (GoogleTokenInfo.generation) that the handle is bound to: an opaque Warden-side ID, not upstream data.
 */
export const HOSTED_EMAIL_TYPE = "application/x-warden-email-part";
export function hostedEmailType(generation: string | null): string {
  return generation === null ? HOSTED_EMAIL_TYPE : `${HOSTED_EMAIL_TYPE}; grant=${generation}`;
}
/** The connection ID of a hosted email handle type: null for none, undefined when the type is not a hosted email type. */
export function hostedGrantOf(type: string): string | null | undefined {
  if (type === HOSTED_EMAIL_TYPE) return null;
  const prefix = `${HOSTED_EMAIL_TYPE}; grant=`;
  return type.startsWith(prefix) && type.length > prefix.length ? type.slice(prefix.length) : undefined;
}

/** The AttachmentStore port (TenantPorts.attachments): what the flows and the fetch use. */
export type AttachmentHandleStore = Pick<AttachmentStore, "mint" | "get" | "ttlMinutes">;

/** Unguessable, agent-bound, short-lived references to attachments of delivered messages. */
export class AttachmentStore {
  constructor(private readonly db: SqlDatabase, private readonly now: () => Date, readonly ttlMinutes: number) {}

  mint(input: HandleInput): string {
    const id = `att_${randomBytes(18).toString("base64url")}`;
    const now = this.now();
    statement(this.db, "DELETE FROM attachment_handles WHERE expires_at <= ?").run(now.toISOString());
    statement(this.db, `INSERT INTO attachment_handles (id, agent, request_id, source, operation, via, type, size, locator, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, input.agent, input.requestId, input.source, input.operation, input.via, input.type,
      input.size, JSON.stringify(input.locator), now.toISOString(), new Date(now.getTime() + this.ttlMinutes * 60_000).toISOString());
    return id;
  }

  /** Another agent's handle and an expired handle look the same as an unknown handle. */
  get(id: string, agent: string): HandleRow | undefined {
    const row = statement(this.db, "SELECT * FROM attachment_handles WHERE id = ?").get(id) as
      (Record<string, unknown> & { agent: string; expires_at: string }) | undefined;
    if (!row || row.agent !== agent || row.expires_at <= this.now().toISOString()) return undefined;
    return { id, agent, requestId: (row.request_id as string | null) ?? null, source: row.source as SourceName, operation: row.operation as Operation,
      via: row.via as "approval" | "rule", type: row.type as string, size: (row.size as number | null) ?? null,
      locator: JSON.parse(row.locator as string) as Record<string, unknown>, createdAt: row.created_at as string, expiresAt: row.expires_at as string };
  }
}

export interface FetchedAttachment {
  name: string; type: string; size: number; data: Buffer;
  /**
   * The hosted email fetch: the decision of the current rules on the message snapshot that this fetch read, which the
   * backend keeps in memory until the attachment is delivered. The service calls it right before delivery. Never stored.
   */
  check?: () => boolean;
}
/**
 * A source answers with the bytes, `{ tooLarge }` before it reads a file over the cap, null when the file is gone, or
 * `{ denied }` when the rules refuse the message as it is now (the hosted email fetch reads it again).
 */
export type BackendFetch = FetchedAttachment | { tooLarge: number } | { denied: true } | null;
export interface AttachmentBackend {
  /** Current rules and account identity. A deny, a changed account or a hidden chat gives false. */
  permitted(agent: string, row: HandleRow): boolean;
  fetch(row: HandleRow, maxBytes: number): Promise<BackendFetch>;
}

export type AttachmentResult =
  /** `text` is set only when the caller asked for format "text". */
  | { status: "ok"; attachment: { name: string; type: string; size: number }; data: Buffer; text?: TextResult }
  | { status: "too_large"; size: number | null }
  | { status: "not_available" };

/** Fetches one approved attachment. It never asks the owner again. */
export class AttachmentService {
  constructor(private readonly d: {
    store: AttachmentHandleStore;
    backends: Record<SourceName, AttachmentBackend | undefined>;
    audit: AuditLog;
    maxBytes: number;
    now: () => Date;
    transaction: <T>(work: () => T) => T;
    /** limits for format "text". Default: the config defaults. */
    text?: TextLimits;
    /** local transcription for audio. Default: not installed. */
    transcribe?: TranscribeConfig;
    /** The extractor of the context (the AttachmentText port). Default: none, so text answers "unavailable". */
    extract?: ExtractTextFn;
    /** The transcriber of the context. Default: none, so text answers "unavailable". */
    transcriber?: TranscribeFn;
    /**
     * The hosted profile (review round 1, M2): a handle row holds no upstream type or size. The answer takes the type
     * and the size from the current read, and the audit entry holds neither. Default false: as before.
     */
    hosted?: boolean;
  }) {}

  get limits(): { maxBytes: number; ttlMinutes: number; text: TextLimits; transcribe: TranscribeConfig } {
    return { maxBytes: this.d.maxBytes, ttlMinutes: this.d.store.ttlMinutes, text: this.d.text ?? TEXT_DEFAULTS, transcribe: this.d.transcribe ?? TRANSCRIBE_DEFAULTS };
  }

  /** Warden extracts the text of a document and transcribes audio on this Mac. */
  private text(type: string, data: Buffer, signal: AbortSignal | undefined): Promise<TextResult> {
    const { text, transcribe: config } = this.limits;
    return isAudioType(type)
      ? (this.d.transcriber ?? UNAVAILABLE_ATTACHMENT_TEXT.transcribe)(type, data, config, text.maxChars, { signal })
      : (this.d.extract ?? UNAVAILABLE_ATTACHMENT_TEXT.extract)(type, data, text, { signal });
  }

  /** With format "text", Warden extracts the text only after every check passed. The checks do not change. */
  async get(ctx: CallContext, id: string, options: { format?: "text" } = {}): Promise<AttachmentResult> {
    assertAuthorized(ctx);
    const row = typeof id === "string" && id.length <= 100 ? this.d.store.get(id, ctx.agent.id) : undefined;
    const backend = row ? this.d.backends[row.source] : undefined;
    let result: AttachmentResult = { status: "not_available" };
    let note: string = row ? "denied" : "unknown_attachment";
    if (row && backend && backend.permitted(ctx.agent.id, row)) {
      if (row.size !== null && row.size > this.d.maxBytes) { result = { status: "too_large", size: row.size }; note = "too_large"; }
      else {
        try {
          const fetched = await backend.fetch(row, this.d.maxBytes);
          assertAuthorized(ctx);
          // The rules can change during the download. Check again before the bytes leave Warden.
          if (!fetched) note = "source_failed";
          else if ("denied" in fetched) note = "denied";
          else if ("tooLarge" in fetched) { result = { status: "too_large", size: fetched.tooLarge }; note = "too_large"; }
          else if (fetched.data.length > this.d.maxBytes) { result = { status: "too_large", size: fetched.data.length }; note = "too_large"; }
          else if (!this.permitted(backend, ctx.agent.id, row, fetched)) note = "denied";
          // The type is the one that Warden checked when it issued the handle. Hosted: the one of the current read.
          else {
            const type = this.d.hosted ? fetched.type : row.type;
            const ok: AttachmentResult = { status: "ok", attachment: { name: fetched.name, type, size: fetched.data.length }, data: fetched.data };
            if (options.format === "text") {
              ok.text = await this.text(type, fetched.data, ctx.signal);
              assertAuthorized(ctx);
            }
            // Extraction and transcription take time. Check the rules again before the text leaves Warden.
            if (options.format === "text" && !this.permitted(backend, ctx.agent.id, row, fetched)) note = "denied";
            else { result = ok; note = "returned"; }
          }
        } catch (error) {
          if (ctx.signal?.aborted || ctx.isAuthorized?.() === false) throw error;
          note = "source_failed";
        }
      }
    }
    this.audit(ctx, row, result, note, options.format);
    return result;
  }

  /** The final decision before delivery: the current rules and account, and the decision on the snapshot of this fetch. */
  private permitted(backend: AttachmentBackend, agent: string, row: HandleRow, fetched: FetchedAttachment): boolean {
    return backend.permitted(agent, row) && (fetched.check ? fetched.check() : !this.d.hosted || row.source !== "email");
  }

  /**
   * The entry holds counts and types only. Never a name, a message URI, bytes, text or a transcript.
   * Hosted: no type and no size either, because both come from the upstream (review round 1, M2).
   */
  private audit(ctx: CallContext, row: HandleRow | undefined, result: AttachmentResult, note: string, format: "text" | undefined): void {
    const text = result.status === "ok" ? result.text : undefined;
    const delivered = result.status === "ok";
    this.d.transaction(() => this.d.audit.append({
      ts: this.d.now().toISOString(), agent: ctx.agent.id, tool: "get_attachment", question: null, purpose: null, task_id: null,
      jev: null, approval_path: "none", weak: false, status: result.status, request_id: row?.requestId ?? null,
      ...(row ? { source: row.source } : {}), note,
      items: [{ resource: "warden://attachment", rule: row?.via === "approval" ? "parent message approved" : row ? "parent message allowed by rule" : "no handle",
        decision: delivered ? "allow" : "deny", outcome: note, delivered_count: delivered ? 1 : 0 }],
      args: { ...(this.d.hosted ? {} : { type: row?.type ?? null, size: result.status === "ok" ? result.attachment.size : null }),
        ...(format === "text" ? { format, text_status: text?.status ?? null, text_chars: text?.chars ?? null } : {}),
        // a transcript, not the text of a document. Never the transcript itself.
        ...(format === "text" && row && !this.d.hosted && isAudioType(row.type) ? { text_kind: "transcript" } : {}) },
    }));
  }
}
