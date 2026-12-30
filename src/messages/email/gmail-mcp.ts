import { z } from "zod";
import type { UpstreamMcp } from "../../upstream/mcp.js";
import { UpstreamToolNotFoundError } from "../../upstream/mcp.js";
import { SourceUnavailableError } from "../types.js";
import { participantFields, type Addr, type DraftRevision, type GmailAdapter, type MessageBody, type MessageMeta, type ThreadMeta } from "./adapter.js";

/** The only Gmail MCP tools Warden calls. All are read-only. */
export const GMAIL_ALLOWLIST = ["search_threads", "get_thread", "get_message", "list_labels", "list_drafts", "get_draft"] as const;

const messageSchema = z.object({
  id: z.string().min(1), messageId: z.string().min(1).optional(), threadId: z.string().min(1).optional(), sender: z.string().optional(),
  toRecipients: z.array(z.string()).optional(), ccRecipients: z.array(z.string()).optional(),
  date: z.string().optional(), labelIds: z.array(z.string()).optional(), subject: z.string().optional(),
  plaintextBody: z.string().optional(), htmlBody: z.string().optional(),
  attachments: z.array(z.object({ filename: z.string().optional(), mimeType: z.string().optional() })).optional(),
  /** The names from the address headers. sender and the recipient lists hold addresses only. */
  addressDisplayNames: z.array(z.object({ emailAddress: z.string().optional(), displayName: z.string().optional() })).optional(),
});
type McpMessage = z.infer<typeof messageSchema>;
const threadSchema = z.object({ id: z.string().min(1), messages: z.array(messageSchema).optional(),
  messageCount: z.number().int().nonnegative().nullish() });
/** search_threads gives at most this many messages of a thread. get_thread gives them all. */
const SEARCH_MESSAGES = 5;
const THREAD_BATCH = 8;
/** Without a count, a full list can be a cut one. */
const isCut = (t: z.infer<typeof threadSchema>): boolean => {
  const given = t.messages?.length ?? 0;
  return typeof t.messageCount === "number" ? t.messageCount > given : given >= SEARCH_MESSAGES;
};
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SourceUnavailableError("Gmail MCP returned an invalid response.");
  return result.data;
}
/** Gives each address without a name the name that Google lists for it. */
function named(meta: MessageMeta, m: McpMessage): MessageMeta {
  const names = new Map((m.addressDisplayNames ?? []).flatMap((n) => n.emailAddress && n.displayName?.trim() ? [[n.emailAddress.toLowerCase(), n.displayName.trim()] as const] : []));
  const fill = (a: Addr): Addr => a.name ? a : { ...a, name: names.get(a.address.toLowerCase()) ?? null };
  return { ...meta, from: meta.from && fill(meta.from), to: meta.to.map(fill), cc: meta.cc.map(fill) };
}
function baseMeta(m: McpMessage): MessageMeta {
  const at = new Date(m.date ?? 0);
  if (!Number.isFinite(at.getTime())) throw new SourceUnavailableError("Gmail MCP returned an invalid date.");
  return { id: m.id, threadId: m.threadId ?? m.id,
    ...participantFields(m.sender ?? "", m.toRecipients ?? [], m.ccRecipients ?? []),
    at: at.toISOString(), labelIds: m.labelIds ?? [] };
}
function draftRevision(d: McpMessage): DraftRevision {
  return { messageId: d.messageId ?? null, fields: d.date === undefined ? null
    : JSON.stringify([new Date(d.date).getTime(), d.threadId ?? null, d.sender ?? "", d.toRecipients ?? [], d.ccRecipients ?? []]) };
}
/** The message ID decides when both sides have one. Else the date and the participants must be there and equal. */
const sameRevision = (a: DraftRevision, b: DraftRevision): boolean =>
  a.messageId !== null && b.messageId !== null ? a.messageId === b.messageId : a.fields !== null && a.fields === b.fields;
const cursorSchema = z.object({ t: z.string().nullable(), d: z.string().nullable() });

/** both lists share a bounded page, because search_threads excludes drafts. */
export class GmailMcpAdapter implements GmailAdapter {
  readonly path = "mcp" as const;
  readonly marksSpam = false;
  /** `displayNames`: use addressDisplayNames (the hosted profile). Default false: self-hosted output stays as it was. */
  constructor(private readonly upstream: UpstreamMcp, private readonly ensureReady: () => Promise<void>, private readonly o: { displayNames?: boolean } = {}) {}

  private readonly toMeta = (m: McpMessage): MessageMeta => this.o.displayNames ? named(baseMeta(m), m) : baseMeta(m);
  private draftMeta(d: McpMessage): MessageMeta {
    const meta = this.toMeta({ ...d, id: `d-${d.id}` });
    return { ...meta, labelIds: [...new Set([...meta.labelIds, "DRAFT"])], draft: draftRevision(d) };
  }

  private async call(name: (typeof GMAIL_ALLOWLIST)[number], args: Record<string, unknown>, allowMissing = false): Promise<Record<string, unknown> | null> {
    await this.ensureReady();
    try { return await this.upstream.call(name, args); }
    catch (error) {
      if (allowMissing && error instanceof UpstreamToolNotFoundError && error.tool === name) {
        const target = name === "get_message" ? { kind: "message", id: args.messageId }
          : name === "get_draft" ? { kind: "draft", id: args.draftId }
          : name === "get_thread" ? { kind: "thread", id: args.threadId } : null;
        const resource = error.resourceInfo;
        if (target && (!resource || (resource.resourceName.split("/").at(-1) === target.id
          && resource.resourceType.split("/").at(-1)?.toLowerCase() === target.kind))) return null;
      }
      throw new SourceUnavailableError("Gmail MCP failure", { cause: error });
    }
  }

  async search(q: string, opts: { pageToken?: string; pageSize: number }): Promise<{ threads: ThreadMeta[]; next: string | null }> {
    let cursor = { t: "" as string | null, d: "" as string | null };
    if (opts.pageToken) {
      try { cursor = parse(cursorSchema, JSON.parse(Buffer.from(opts.pageToken, "base64url").toString())); }
      catch { throw new SourceUnavailableError("Invalid Gmail page token."); }
    }
    const size = Math.max(1, Math.min(50, opts.pageSize));
    const threads: ThreadMeta[] = [];
    if (cursor.t !== null) {
      const pageSize = cursor.d === null ? size : Math.ceil(size / 2);
      const response = await this.call("search_threads", { query: q, pageSize, includeTrash: true,
        view: "THREAD_VIEW_METADATA_ONLY", ...(cursor.t ? { pageToken: cursor.t } : {}) });
      const r = parse(z.object({ threads: z.array(threadSchema).optional(), nextPageToken: z.string().optional() }), response);
      if ((r.threads?.length ?? 0) > pageSize) throw new SourceUnavailableError("Gmail exceeded the requested page size.");
      threads.push(...await this.complete(r.threads ?? []));
      cursor.t = r.nextPageToken || null;
    }
    const remaining = size - threads.length;
    if (cursor.d !== null && remaining > 0) {
      const response = await this.call("list_drafts", { query: q, pageSize: remaining, view: "DRAFT_VIEW_METADATA_ONLY",
        ...(cursor.d ? { pageToken: cursor.d } : {}) });
      const r = parse(z.object({ drafts: z.array(messageSchema).optional(), nextPageToken: z.string().optional() }), response);
      if ((r.drafts?.length ?? 0) > remaining) throw new SourceUnavailableError("Gmail exceeded the requested page size.");
      threads.push(...(await this.completeDrafts(r.drafts ?? [])).map((d) => { const m = this.draftMeta(d); return { id: m.threadId, messages: [m] }; }));
      cursor.d = r.nextPageToken || null;
    }
    return { threads, next: cursor.t !== null || cursor.d !== null ? Buffer.from(JSON.stringify(cursor)).toString("base64url") : null };
  }

  /** The threads of one search page, each with all its messages. At most one get_thread for each thread of the page. */
  private async complete(found: Array<z.infer<typeof threadSchema>>): Promise<ThreadMeta[]> {
    const out: ThreadMeta[] = [];
    for (let i = 0; i < found.length; i += THREAD_BATCH) {
      const batch = await Promise.all(found.slice(i, i + THREAD_BATCH).map(async (t): Promise<ThreadMeta | null> => {
        if (!isCut(t)) return { id: t.id, messages: (t.messages ?? []).map(this.toMeta) };
        const full = await this.thread(t.id);
        if (full && full.id !== t.id) throw new SourceUnavailableError("Gmail MCP returned another thread.");
        // Drafts come only from list_drafts, with their draft ID.
        return full && { id: full.id, messages: full.messages.filter((m) => !m.labelIds.includes("DRAFT")) };
      }));
      // null: the thread was deleted after the search.
      out.push(...batch.filter((t): t is ThreadMeta => t !== null));
    }
    return out;
  }

  /**
   * The drafts of one list page. list_drafts can omit the sender and the message ID, which get_draft gives.
   * The rules and the revision check need both. At most one get_draft for each draft of the page.
   */
  private async completeDrafts(listed: McpMessage[]): Promise<McpMessage[]> {
    const out: McpMessage[] = [];
    for (let i = 0; i < listed.length; i += THREAD_BATCH) {
      const batch = await Promise.all(listed.slice(i, i + THREAD_BATCH).map(async (d): Promise<McpMessage | null> => {
        if (d.messageId && d.sender) return d;
        const response = await this.call("get_draft", { draftId: d.id, messageFormat: "METADATA_ONLY" }, true);
        if (response === null) return null;
        // Used as it is, not merged with the list entry: the two can be of different revisions.
        const full = parse(messageSchema, response);
        if (full.id !== d.id) throw new SourceUnavailableError("Gmail MCP returned another draft.");
        return full;
      }));
      // null: the draft was deleted after the list.
      out.push(...batch.filter((d): d is McpMessage => d !== null));
    }
    return out;
  }

  async thread(id: string): Promise<ThreadMeta | null> {
    // A draft locator stays internal. Metadata retains the real Gmail thread ID for the response.
    if (id.startsWith("d-")) {
      const response = await this.call("get_draft", { draftId: id.slice(2), messageFormat: "METADATA_ONLY" }, true);
      if (response === null) return null;
      const draft = parse(messageSchema, response);
      const message = this.draftMeta(draft);
      const regular = message.threadId === message.id ? null : await this.thread(message.threadId);
      const messages = [...new Map([...(regular?.messages ?? []).filter((m) => m.id !== draft.messageId), message].map((m) => [m.id, m])).values()];
      return { id: message.threadId, messages };
    }
    const response = await this.call("get_thread", { threadId: id, messageFormat: "METADATA_ONLY" }, true);
    if (response === null) return null;
    const r = parse(threadSchema, response);
    return { id: r.id, messages: (r.messages ?? []).map(this.toMeta) };
  }

  async threadOf(messageId: string): Promise<string | null> {
    const draft = messageId.startsWith("d-");
    const response = draft
      ? await this.call("get_draft", { draftId: messageId.slice(2), messageFormat: "METADATA_ONLY" }, true)
      : await this.call("get_message", { messageId, messageFormat: "METADATA_ONLY" }, true);
    if (response === null) return null;
    const message = parse(messageSchema, response);
    if (!draft && !message.threadId) throw new SourceUnavailableError("Gmail MCP returned no thread ID.");
    if (message.id !== (draft ? messageId.slice(2) : messageId)) throw new SourceUnavailableError("Gmail MCP returned another message.");
    return draft ? messageId : message.threadId!;
  }

  async body(messageId: string, draft?: DraftRevision): Promise<MessageBody | null> {
    const response = messageId.startsWith("d-")
      ? await this.call("get_draft", { draftId: messageId.slice(2), messageFormat: "FULL_CONTENT" }, true)
      : await this.call("get_message", { messageId, messageFormat: "FULL_CONTENT" }, true);
    if (response === null) return null;
    const m = parse(messageSchema, response);
    if (m.id !== (messageId.startsWith("d-") ? messageId.slice(2) : messageId)) throw new SourceUnavailableError("Gmail MCP returned another message.");
    // The rules judged the participants of `draft`. The content of another revision can have other participants.
    if (draft && !sameRevision(draft, draftRevision(m))) throw new SourceUnavailableError("The Gmail draft changed during the read.");
    return { id: messageId, subject: m.subject ?? "", text: m.plaintextBody ?? "", html: m.htmlBody || null,
      attachments: (m.attachments ?? []).map((a) => ({ name: a.filename ?? "attachment", type: a.mimeType ?? "application/octet-stream", size: null })) };
  }

  async spamThreadIds(q: string, maxPages: number): Promise<Set<string>> {
    const ids = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const response = await this.call("search_threads", { query: `${q} in:spam`, pageSize: 50, includeTrash: true,
        view: "THREAD_VIEW_METADATA_ONLY", ...(pageToken ? { pageToken } : {}) });
      const r = parse(z.object({ threads: z.array(z.object({ id: z.string().min(1) })).optional(), nextPageToken: z.string().optional() }), response);
      for (const t of r.threads ?? []) ids.add(t.id);
      if (!r.nextPageToken) break;
      pageToken = r.nextPageToken;
    }
    return ids;
  }
}
