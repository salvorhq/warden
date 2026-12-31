import type { Folder } from "../types.js";
import type { DraftOriginSource } from "./draft-origins.js";
import { parseAddressList } from "./uri.js";

export interface Addr { address: string; name: string | null }
/** The Gmail API path only: the headers for the check of the original email of a draft (draft-origins.ts). They never reach the agent. */
export interface OriginHeaders {
  /** The values as Gmail gives them. An absent header has none. */
  messageId: string[]; inReplyTo: string[]; references: string[];
  /** false: the answer of Gmail has no headers at all. Then the empty lists above do not say that the message has no reply headers. */
  complete: boolean;
  /** The people of this message when it is an original email, also with an unusual address. Without Bcc. null: it names nobody, or Warden cannot read one of them. */
  people: Addr[] | null;
  /** The same people with Bcc, for an original that is or can be a draft. */
  draftPeople: Addr[] | null;
}
export interface MessageMeta {
  id: string; threadId: string; from: Addr | null; to: Addr[]; cc: Addr[]; participantsValid: boolean; at: string; labelIds: string[];
  /**
   * Only for a message that can be a draft (mayBeDraft). Absent: it has no Bcc header. null: Warden cannot read it. A message without
   * labels can still be ordinary email. Its Bcc never counts then (withoutBcc).
   */
  bcc?: Addr[] | null;
  origin?: OriginHeaders;
  /** A draft of the MCP path: the ID of its message. Google does not list this field for a metadata view, so it can be absent. */
  draftMessageId?: string;
  /** Only from the check of a draft in Warden Cloud: the metadata of Google lists a file. So a RAW of this draft is not the whole draft. */
  listsFiles?: true;
}
/** Gmail always labels a draft. A message without labels can be one: the label can be missing in the answer. */
export const mayBeDraft = (m: Pick<MessageMeta, "labelIds">): boolean => !m.labelIds.length || m.labelIds.includes("DRAFT");
/** An ordinary email for the rules and the query: only the Bcc of a draft counts. */
export const withoutBcc = ({ bcc: _bcc, ...meta }: MessageMeta): MessageMeta => meta;
export interface ThreadMeta { id: string; messages: MessageMeta[] }
export interface MessageBody {
  id: string; subject: string; text: string; html: string | null; attachments: Array<{ name: string; type: string; size: number | null }>;
  /**
   * The Gmail API path only: the stable part of each attachment, in the order of `attachments` (the part ID, else the
   * attachment ID). null: the part has no such ID. It never reaches the agent.
   */
  parts?: Array<string | null>;
  /**
   * The Gmail API path only: the content revision of each attachment, in the order of `attachments` (review round 3,
   * finding 4). An opaque digest of fields that Gmail never changes for this message. null: none is available. The
   * hosted profile issues a handle only when every attachment has one. It never reaches the agent or storage.
   */
  revisions?: Array<string | null>;
  /**
   * The Gmail API path only: the file part of each attachment from the same response, in the order of `attachments`.
   * The hosted profile reads the bytes of each part once at issuance to bind a content digest into the proof (review
   * round 4, finding 4). In memory only. It never reaches the agent or storage.
   */
  files?: SnapshotPart[];
  /** Only from DraftOriginSource.content: the metadata of the draft in the same answer. It never reaches the agent. */
  draft?: MessageMeta;
}

/**
 * The nth attachment with this file name in the message listing. Names alone are not unique.
 * The hosted profile stores no name: { part, nth } is the nth attachment with this stable part (MessageBody.parts).
 */
export type AttachmentRef = { name: string; nth: number } | { part: string; nth: number };
export type AttachmentBytes = { name: string; type: string; size: number; data: Buffer } | { tooLarge: number };

/** One file part of a message snapshot. It stays in memory for one fetch. It never reaches the agent or storage. */
/** `revision`: as MessageBody.revisions, from the same response. Absent or null: no content revision. */
export interface SnapshotPart { name: string; type: string; size: number | null; part: string | null; revision?: string | null; attachmentId?: string; data?: string }
/**
 * One current read of a message (the hosted attachment fetch, review round 1, M4): the participants and the file parts
 * come from the same Gmail response, so the policy and the part identity judge the same message.
 */
export interface MessageSnapshot { meta: MessageMeta; parts: SnapshotPart[] }

/** One account's read path. Both paths return the same shapes. */
export interface GmailAdapter {
  readonly path: "mcp" | "api";
  /** false: labelIds can miss SPAM, so the source tags spam with spamThreadIds(). */
  readonly marksSpam: boolean;
  /** `draftQuery`: another query for the list of drafts. Only the MCP path has a separate list. Absent: `q`. */
  search(q: string, opts: { pageToken?: string; pageSize: number; draftQuery?: string }): Promise<{ threads: ThreadMeta[]; next: string | null }>;
  threadOf(messageId: string): Promise<string | null>;
  thread(id: string): Promise<ThreadMeta | null>;
  body(messageId: string): Promise<MessageBody | null>;
  spamThreadIds?(q: string, maxPages: number): Promise<Set<string>>;
  /** The lookups for the original email of a draft. The ones of the MCP path are for Warden Cloud only (EmailSource.origins). */
  origins?(): DraftOriginSource;
  /** only the Gmail API reads attachment bytes. null: the message or file is gone. */
  attachment?(messageId: string, ref: AttachmentRef, maxBytes: number): Promise<AttachmentBytes | null>;
  /** The Gmail API path: one current read of a message (format full). null: the message is gone. */
  snapshot?(messageId: string): Promise<MessageSnapshot | null>;
  /**
   * The Gmail API path: the bytes of one part of a snapshot. It throws when the answer does not fit the part (another
   * size). null: the part has no bytes.
   */
  partBytes?(messageId: string, part: SnapshotPart, maxBytes: number, opts?: PartReadOptions): Promise<AttachmentBytes | null>;
}

/**
 * The read budget of one hosted call (review round 5, finding 26): the encoded bytes that the issuance reads of the call
 * may still read. Each read takes the bytes that it actually read. It lives in the call frame, never in a module.
 */
export interface ReadBudget { left: number }
/** `signal`: the read and its waits stop when it aborts. `budget`: the read stops at the bytes left and takes the bytes read. */
export interface PartReadOptions { signal?: AbortSignal; budget?: ReadBudget }

export const splitAddressList = parseAddressList;

export function participantFields(fromRaw: string, toRaw: string[], ccRaw: string[]) {
  const from = parseAddressList(fromRaw);
  const to = toRaw.map(parseAddressList);
  const cc = ccRaw.map(parseAddressList);
  const valid = from !== null && from.length <= 1 && (!fromRaw.trim() || from.length === 1)
    && to.every((v) => v !== null) && cc.every((v) => v !== null);
  if (!valid) return { from: null, to: [], cc: [], participantsValid: false };
  return { from: from![0] ?? null, to: to.flat() as Addr[], cc: cc.flat() as Addr[], participantsValid: true };
}

/** The people of the Bcc headers. undefined: there is no Bcc header. null: Warden cannot read one of them. */
export function bccField(raw: string[]): Addr[] | null | undefined {
  if (!raw.length) return undefined;
  const lists = raw.map(parseAddressList);
  return lists.some((list) => list === null) ? null : lists.flat() as Addr[];
}

/** Spec §4.4: system labels decide the folder. */
export function folderOf(labelIds: string[], spam: boolean): Folder {
  const has = (l: string) => labelIds.includes(l);
  if (has("TRASH")) return "trash";
  if (spam || has("SPAM")) return "spam";
  if (has("DRAFT")) return "drafts";
  if (has("SENT")) return "sent";
  if (has("INBOX")) return "inbox";
  return "archived";
}
