import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import { createHash, randomBytes } from "node:crypto";
import type { AuditLog } from "./audit.js";
import { assertReplySpace } from "./application/context.js";
import { assertAuthorized, type CallContext } from "./core.js";
import { TEXT_DEFAULTS, TRANSCRIBE_DEFAULTS, UNAVAILABLE_ATTACHMENT_TEXT, type ExtractTextFn, type TextLimits, type TextResult,
  type TranscribeConfig, type TranscribeFn } from "./ports/attachment-text.js";
import { CHAT_URI, chatOfMessage, type Operation, type SourceName } from "./messages/types.js";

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

const MEDIA_TYPES: readonly string[] = Object.freeze([DOCUMENT_EXTENSIONS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, AUDIO_EXTENSIONS].flatMap((list) => Object.values(list)).concat("text/rtf"));
/** True for a type that mediaType() can return. */
export function isSupportedMedia(type: string): boolean {
  return MEDIA_TYPES.includes(type);
}

/** format "text" on an audio file gives a transcript. */
export function isAudioType(type: string): boolean {
  return AUDIO_TYPES.has(type);
}

const MAX_NAME = 200;
/** Names come from third parties. Strip path parts and control characters. */
const cleanName = (name: string): string => (name.replace(/\\/g, "/").split("/").pop() ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim();
/** The name of an email attachment or a calendar attachment. */
export function safeName(name: string): string {
  return cleanName(name).slice(0, MAX_NAME) || "attachment";
}
/**
 * The name of a WhatsApp file. A long name keeps an extension that Warden knows, because the extension decides the media
 * type. A safe name does not change when it goes through here again.
 */
export function safeWhatsAppName(name: string): string {
  const clean = cleanName(name);
  if (clean.length <= MAX_NAME) return clean || "attachment";
  const known = isSupportedMedia(mediaType(clean, "") ?? "");
  const extension = known ? clean.slice(clean.lastIndexOf(".")) : "";
  return clean.slice(0, MAX_NAME - extension.length).trimEnd() + extension;
}

export interface HandleInput {
  agent: string;
  /** The identity of that agent (AgentRow.uid). Absent: the hosted profile. */
  agentUid?: string;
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
export interface HandleRow extends Omit<HandleInput, "locator" | "agentUid"> { id: string; locator: Record<string, unknown>; createdAt: string; expiresAt: string }

/**
 * The email locator of the hosted profile (review B2): identifiers only. `part` is the stable Gmail part (the part ID,
 * else the attachment ID) and `nth` its position among parts with that key. No file name, no participant, no address.
 */
export interface HostedEmailLocator { account: string; message: string; part: string; nth: number }
/** The only keys of a hosted email locator. A hosted AttachmentStore port can refuse a locator with any other key. */
export const HOSTED_EMAIL_LOCATOR_KEYS: readonly string[] = Object.freeze(["account", "message", "part", "nth"]);

/**
 * The type column of a hosted email handle (review round 1, M2): a fixed internal value, never the type that Gmail
 * gives. The fetch takes the type and the size from the current read. Its parameters hold the evidence of the handle,
 * in this order (review round 2, findings 4, 5 and 7):
 * - grant: the connection ID (GoogleTokenInfo.generation) that the handle is bound to. Required.
 * - proof: "<salt>.<sha256 hex>", a one-way digest of the message identity at the issue (the participant set, the
 *   structure and the content revisions of the complete file part list, see emailProof), with a random salt of this
 *   handle. Required.
 * - fit: the purpose score of a rule handle, so the fetch decides the purpose again with the threshold of its own
 *   context. Required for a rule handle, absent for an approval handle.
 * No parameter holds an upstream value: the grant and the fit are Warden values, and the proof is a salted hash.
 */
export const HOSTED_EMAIL_TYPE = "application/x-warden-email-part";
export interface HostedEmailEvidence { grant: string; proof: string; fit?: number }
const GRANT_VALUE = /^[A-Za-z0-9._:-]{1,64}$/;
const PROOF_VALUE = /^[A-Za-z0-9_-]{22}\.[0-9a-f]{64}$/;
const FIT_VALUE = /^[0-9.e-]{1,32}$/;
export function hostedEmailType(e: HostedEmailEvidence): string {
  return `${HOSTED_EMAIL_TYPE}; grant=${e.grant}; proof=${e.proof}${e.fit === undefined ? "" : `; fit=${String(e.fit)}`}`;
}
/** The evidence of a hosted email handle type, or undefined when the type is not one in the exact form above. */
export function hostedEvidenceOf(type: string): HostedEmailEvidence | undefined {
  const [kind, grant, proof, fit, ...rest] = type.split("; ");
  if (kind !== HOSTED_EMAIL_TYPE || rest.length || !grant?.startsWith("grant=") || !proof?.startsWith("proof=")) return undefined;
  const g = grant.slice(6); const p = proof.slice(6);
  if (!GRANT_VALUE.test(g) || !PROOF_VALUE.test(p)) return undefined;
  if (fit === undefined) return { grant: g, proof: p };
  const f = fit.startsWith("fit=") ? fit.slice(4) : "";
  const n = Number(f);
  if (!FIT_VALUE.test(f) || !Number.isFinite(n) || n < 0 || n > 1 || String(n) !== f) return undefined;
  return { grant: g, proof: p, fit: n };
}

/**
 * The WhatsApp locator of the hosted profile: identifiers of the bridge device, the chat and the media item, and the
 * purpose score of the delivery. No file name, no type and no size.
 */
export interface HostedWhatsAppLocator { device: string; chat: string; message: string; item: number; purposeFit: number | null }
/** The only keys of a hosted WhatsApp locator. A hosted AttachmentStore port can refuse a locator with any other key. */
export const HOSTED_WHATSAPP_LOCATOR_KEYS: readonly string[] = Object.freeze(["device", "chat", "message", "item", "purposeFit"]);
/** The type column of a hosted WhatsApp handle: a fixed internal value. The fetch gives the type of the file. */
export const HOSTED_WHATSAPP_TYPE = "application/vnd.warden.whatsapp-handle";
/** The locator of a hosted WhatsApp handle of this device, or undefined when any part of the row is not in the exact form. */
export function hostedWhatsAppLocator(row: Pick<HandleRow, "type" | "size" | "locator">, device: string): HostedWhatsAppLocator | undefined {
  const { locator } = row;
  if (row.type !== HOSTED_WHATSAPP_TYPE || row.size !== null || !locator || typeof locator !== "object") return undefined;
  const keys = Object.keys(locator);
  if (keys.length !== HOSTED_WHATSAPP_LOCATOR_KEYS.length || !HOSTED_WHATSAPP_LOCATOR_KEYS.every((key) => Object.hasOwn(locator, key))) return undefined;
  const { device: owner, chat, message, item, purposeFit } = locator;
  if (owner !== device || typeof chat !== "string" || !CHAT_URI.test(chat) || typeof message !== "string" || chatOfMessage(message) !== chat) return undefined;
  if (!Number.isSafeInteger(item) || (item as number) < 1) return undefined;
  if (purposeFit !== null && !(typeof purposeFit === "number" && purposeFit >= 0 && purposeFit <= 1)) return undefined;
  return { device, chat, message, item: item as number, purposeFit };
}

/** A new random salt for the proof of one hosted handle: 16 bytes, base64url (22 characters). */
export const proofSalt = (): string => randomBytes(16).toString("base64url");
/** The evidence of a hosted email handle that one read of the message gives. */
export interface EmailProofEvidence { message: string; participants: string[]; parts: Array<{ part: string | null; size: number | null; revision: string | null | undefined }>; index: number }
const DIGEST_VALUE = /^[0-9a-f]{64}$/;
/** The content digest of the bytes of one attachment part: sha256 hex. It stays in memory. */
export const contentDigest = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
function proofStructure(evidence: EmailProofEvidence): string | undefined {
  if (evidence.parts.some((p) => typeof p.revision !== "string" || !p.revision)) return undefined;
  return JSON.stringify({ v: 3, message: evidence.message, participants: [...new Set(evidence.participants)].sort(),
    parts: evidence.parts.map((p) => [p.part, p.size, p.revision]), index: evidence.index });
}
const proofHalf = (salt: string, label: string, input: string) => createHash("sha256").update(salt).update("\n").update(label).update("\n").update(input).digest("hex").slice(0, 32);
/**
 * The proof of a hosted email handle: "<salt>.<structure><content>", two halves of 32 sha256 hex each. The structure
 * half binds the message ID, the sorted set of participant addresses, the key, the size and the content revision
 * (MessageBody.revisions) of each file part of the complete part list in order, and the index of the handle's part.
 * The content half binds the same input plus the sha256 digest of the bytes of the handle's part, read at issuance
 * (review round 4, finding 4). No name, no type. The fetch checks the structure half before it reads any bytes, and the
 * complete proof after the download. Every part must have a revision and the digest must be a sha256 hex (review round
 * 3 and 4, finding 4): emailProof is undefined without them, so no handle is issued.
 */
export function emailProof(salt: string, evidence: EmailProofEvidence & { digest: string | null | undefined }): string | undefined {
  const structure = proofStructure(evidence);
  if (!structure || typeof evidence.digest !== "string" || !DIGEST_VALUE.test(evidence.digest)) return undefined;
  return `${salt}.${proofHalf(salt, "structure", structure)}${proofHalf(salt, "content", `${structure}\n${evidence.digest}`)}`;
}
/** The first check of a hosted fetch, before any bytes are read: the structure half of `proof` fits this read. */
export function proofStructureFits(proof: string, evidence: EmailProofEvidence): boolean {
  const dot = proof.indexOf(".");
  const structure = proofStructure(evidence);
  return dot > 0 && !!structure && proof.slice(dot + 1, dot + 33) === proofHalf(proof.slice(0, dot), "structure", structure);
}

/**
 * The AttachmentStore port (TenantPorts.attachments): what the flows and the fetch use. The store must name the source of
 * a handle with sourceOf(), also after the expiry, for as long as it keeps the record. A context with a WhatsApp bridge
 * refuses a store without it. The store can delete an expired record at any time. The handle is then unknown.
 */
export type AttachmentHandleStore = Pick<AttachmentStore, "mint" | "get" | "sourceOf" | "ttlMinutes">;

/** Unguessable, agent-bound, short-lived references to attachments of delivered messages. */
export class AttachmentStore {
  /**
   * `byUid`: a handle belongs to the identity of its agent (AgentRow.uid), and not only to its ID, which another agent can get.
   * A handle with no identity then works for nobody. Self-hosted Warden sets it. The hosted profile stores no identity.
   */
  constructor(private readonly db: SqlDatabase, private readonly now: () => Date, readonly ttlMinutes: number, private readonly options: { byUid?: boolean } = {}) {}

  /** The condition that a handle belongs to the agent with this ID now. */
  private get owned(): string { return this.options.byUid ? "agent = ? AND agent_uid = (SELECT uid FROM agents WHERE id = agent)" : "agent = ?"; }

  mint(input: HandleInput): string {
    const id = `att_${randomBytes(18).toString("base64url")}`;
    const now = this.now();
    statement(this.db, "DELETE FROM attachment_handles WHERE expires_at <= ?").run(now.toISOString());
    statement(this.db, `INSERT INTO attachment_handles (id, agent, request_id, source, operation, via, type, size, locator, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, input.agent, input.requestId, input.source, input.operation, input.via, input.type,
      input.size, JSON.stringify(input.locator), now.toISOString(), new Date(now.getTime() + this.ttlMinutes * 60_000).toISOString());
    if (this.options.byUid) statement(this.db, "UPDATE attachment_handles SET agent_uid = ? WHERE id = ?").run(input.agentUid ?? null, id);
    return id;
  }

  /** The source of a handle of this agent, also after its expiry. It gives no access. Another agent's handle looks unknown. */
  sourceOf(id: string, agent: string): SourceName | undefined {
    const row = statement(this.db, `SELECT source FROM attachment_handles WHERE id = ? AND ${this.owned}`).get(id, agent) as { source: SourceName } | undefined;
    return row?.source;
  }

  /** Another agent's handle and an expired handle look the same as an unknown handle. */
  get(id: string, agent: string): HandleRow | undefined {
    const row = statement(this.db, `SELECT * FROM attachment_handles WHERE id = ? AND ${this.owned}`).get(id, agent) as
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
export type BackendFetch = FetchedAttachment | { tooLarge: number; check?: () => boolean } | { denied: true } | null;
export interface AttachmentBackend {
  /** Current rules and account identity. A deny, a changed account or a hidden chat gives false. */
  permitted(agent: string, row: HandleRow): boolean;
  fetch(row: HandleRow, maxBytes: number): Promise<BackendFetch>;
  /** The limit of this source, when it is lower than the limit of the service. */
  readonly maxBytes?: number;
  /** The limit of a handle that names this source, when the source itself is off now. It changes no other limit and no tool text. */
  readonly handleMaxBytes?: number;
  /** The largest final MCP response in bytes for a file of this source. Absent: no limit. */
  readonly maxReplyBytes?: number;
  /**
   * The text of the file, made next to the source. Only the hosted WhatsApp bridge has it: the text comes from the Mac and
   * the bytes never arrive. Absent: the service fetches the bytes and extracts the text itself.
   */
  text?(row: HandleRow, maxBytes: number): Promise<BackendText>;
}
export type BackendText = { name: string; type: string; size: number; text: TextResult } | { tooLarge: number } | null;

export type AttachmentResult = (
  /** `text` is set only when the caller asked for format "text". `data` is empty when the source made the text itself. */
  | { status: "ok"; attachment: { name: string; type: string; size: number }; data: Buffer; text?: TextResult }
  | { status: "too_large"; size: number | null }
  | { status: "not_available" }
) & {
  /** The limit of the source, when it is lower than limits.maxBytes. */
  maxBytes?: number;
};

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

  /**
   * The response limit of a call with this handle, before any other step. A handle that names no source gets the lowest
   * limit of all sources: it can be one of a source with a limit. maxBytesFor() has the same rule. undefined: no limit.
   */
  replyLimitOf(id: unknown, agent: string): number | undefined {
    const { store, backends } = this.d;
    const known = typeof id === "string" && id.length <= 100 ? this.sourceOf(id, agent) ?? store.get(id, agent)?.source : undefined;
    if (known) return backends[known]?.maxReplyBytes;
    const limits = Object.values(backends).flatMap((backend) => backend?.maxReplyBytes ?? []);
    return limits.length ? Math.min(...limits) : undefined;
  }

  /** The limit of one source. The source can only lower the limit of the service. */
  maxBytesOf(source: SourceName): number {
    return Math.min(this.d.maxBytes, this.d.backends[source]?.maxBytes ?? this.d.maxBytes);
  }

  /**
   * The file limit in an answer. A handle that names no source (its record is deleted, it is of another agent or it never
   * existed) gets the lowest limit of all sources. So no answer gives a WhatsApp handle the higher limit of Gmail, and
   * the three cases look the same. Without a source that has its own limit, this is the limit of the service.
   */
  private maxBytesFor(source: SourceName | undefined): number {
    return source ? Math.min(this.maxBytesOf(source), this.d.backends[source]?.handleMaxBytes ?? this.d.maxBytes) : Math.min(...(Object.keys(this.d.backends) as SourceName[]).map((name) => this.maxBytesOf(name)), this.d.maxBytes);
  }
  /** Without a WhatsApp bridge every source has one limit, so a JavaScript store from before sourceOf() still works. */
  private sourceOf(id: string, agent: string): SourceName | undefined {
    return (this.d.store as Partial<AttachmentHandleStore>).sourceOf?.(id, agent);
  }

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
  async get(ctx: CallContext, id: string, options: {
    format?: "text";
    /** The size in bytes of the final MCP response with this result. It counts only for a source with maxReplyBytes. */
    replyBytes?: (result: AttachmentResult) => number;
  } = {}): Promise<AttachmentResult> {
    assertAuthorized(ctx);
    const valid = typeof id === "string" && id.length <= 100;
    const row = valid ? this.d.store.get(id, ctx.agent.id) : undefined;
    const backend = row ? this.d.backends[row.source] : undefined;
    // An expired handle of this agent still names its source, so the answer gives the limit of that source. It gives no access.
    const source = row?.source ?? (valid ? this.sourceOf(id, ctx.agent.id) : undefined);
    const maxBytes = this.maxBytesFor(source);
    // too_large with the longest size is the longest refusal, so each refusal below fits when this one does.
    if (backend?.maxReplyBytes !== undefined && options.replyBytes) {
      assertReplySpace(ctx, options.replyBytes({ status: "too_large", size: Number.MAX_SAFE_INTEGER, maxBytes }), backend.maxReplyBytes);
    }
    let result: AttachmentResult = { status: "not_available" };
    let note: string = row ? "denied" : "unknown_attachment";
    if (row && backend && backend.permitted(ctx.agent.id, row)) {
      if (row.size !== null && row.size > maxBytes) { result = { status: "too_large", size: row.size }; note = "too_large"; }
      else {
        try {
          // The Mac makes the text, so the bytes never arrive here. The checks below are the same as for the bytes.
          const made = options.format === "text" && backend.text ? await backend.text(row, maxBytes) : undefined;
          const fetched: BackendFetch = made === undefined ? await backend.fetch(row, maxBytes)
            : made && "text" in made ? { name: made.name, type: made.type, size: made.size, data: Buffer.alloc(0) } : made;
          const size = made && "text" in made ? made.size : fetched && "data" in fetched ? fetched.data.length : 0;
          assertAuthorized(ctx);
          // The rules can change during the download. Check again before the bytes leave Warden.
          // Hosted (review round 2, finding 19): a too_large answer names an upstream size, so it comes only after the
          // same final check as the bytes: the handle, its agent and its expiry, the account and the rules.
          if (!fetched) note = backend.permitted(ctx.agent.id, row) ? "source_failed" : "denied";
          else if ("denied" in fetched) note = "denied";
          else if ("tooLarge" in fetched || size > maxBytes) {
            const found = "tooLarge" in fetched ? fetched.tooLarge : size;
            const refused = this.d.hosted ? this.refusal(backend, ctx, row, fetched.check) : null;
            if (refused) note = refused;
            else { result = { status: "too_large", size: found }; note = "too_large"; }
          }
          else if (!this.permitted(backend, ctx.agent.id, row, fetched)) note = "denied";
          else if (this.d.hosted && !this.live(ctx, row)) note = "expired";
          // The type is the one that Warden checked when it issued the handle. Hosted: the one of the current read.
          else {
            const type = this.d.hosted ? fetched.type : row.type;
            const ok: AttachmentResult = { status: "ok", attachment: { name: fetched.name, type, size }, data: fetched.data };
            if (options.format === "text") {
              ok.text = made && "text" in made ? made.text : await this.text(type, fetched.data, ctx.signal);
              assertAuthorized(ctx);
            }
            // Extraction and transcription take time. Check the rules again before the text leaves Warden.
            const refused = options.format !== "text" ? null : this.d.hosted ? this.refusal(backend, ctx, row, fetched.check)
              : this.permitted(backend, ctx.agent.id, row, fetched) ? null : "denied";
            if (refused) note = refused;
            else if (backend.maxReplyBytes !== undefined && (options.replyBytes?.({ ...ok, maxBytes }) ?? 0) > backend.maxReplyBytes) {
              // The file is within its limit, but the encoded answer is not. Never a cut file and never a part of the text.
              result = { status: "too_large", size };
              note = "too_large";
            }
            else { result = ok; note = "returned"; }
          }
        } catch (error) {
          if (ctx.signal?.aborted || ctx.isAuthorized?.() === false) throw error;
          // The rules can deny the message during a read that fails. The entry then says so.
          note = backend.permitted(ctx.agent.id, row) ? "source_failed" : "denied";
        }
      }
    }
    if (maxBytes < this.d.maxBytes) result.maxBytes = maxBytes;
    this.audit(ctx, row, result, note, options.format);
    return result;
  }

  /** The final decision before delivery: the current rules and account, and the decision on the snapshot of this fetch. */
  private permitted(backend: AttachmentBackend, agent: string, row: HandleRow, fetched: { check?: () => boolean }): boolean {
    return backend.permitted(agent, row) && (fetched.check ? fetched.check() : !this.d.hosted || row.source !== "email");
  }
  /** Hosted: the handle still exists for this agent and has not expired, and the call still has its authority. */
  private live(ctx: CallContext, row: HandleRow): boolean {
    if (ctx.signal?.aborted || ctx.isAuthorized?.() === false) return false;
    const now = this.d.store.get(row.id, ctx.agent.id);
    return !!now && now.agent === row.agent && now.expiresAt === row.expiresAt && this.d.now().toISOString() < row.expiresAt;
  }
  /** Hosted: the final check right before a result that discloses upstream information. null: it passes. */
  private refusal(backend: AttachmentBackend, ctx: CallContext, row: HandleRow, check: (() => boolean) | undefined): "denied" | "expired" | null {
    if (!this.permitted(backend, ctx.agent.id, row, { check })) return "denied";
    return this.live(ctx, row) ? null : "expired";
  }

  /**
   * The entry holds counts and types only. Never a name, a message URI, bytes, text or a transcript.
   * Hosted: no type, no size and no character count either, because they come from the upstream (review round 1, M2,
   * round 2, finding 17).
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
        // Hosted (review round 2, finding 17): no measurement of the upstream content, so no character count.
        ...(format === "text" ? { format, text_status: text?.status ?? null, ...(this.d.hosted ? {} : { text_chars: text?.chars ?? null }) } : {}),
        // a transcript, not the text of a document. Never the transcript itself.
        ...(format === "text" && row && !this.d.hosted && isAudioType(row.type) ? { text_kind: "transcript" } : {}) },
    }));
  }
}
