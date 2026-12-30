import { z } from "zod";
import type { UpstreamMcp } from "../../upstream/mcp.js";
import { UpstreamToolNotFoundError } from "../../upstream/mcp.js";
import { messageIds } from "../../gmail/mime.js";
import { SourceUnavailableError } from "../types.js";
import type { DraftOriginSource } from "./draft-origins.js";
import { bccField, participantFields, type Addr, type GmailAdapter, type MessageBody, type MessageMeta, type ThreadMeta } from "./adapter.js";

/** The only Gmail MCP tools Warden calls. All are read-only. */
export const GMAIL_ALLOWLIST = ["search_threads", "get_thread", "get_message", "list_labels", "list_drafts", "get_draft"] as const;

const messageSchema = z.object({
  id: z.string().min(1), messageId: z.string().min(1).optional(), threadId: z.string().min(1).optional(), sender: z.string().optional(),
  toRecipients: z.array(z.string()).optional(), ccRecipients: z.array(z.string()).optional(), bccRecipients: z.array(z.string()).optional(),
  date: z.string().optional(), labelIds: z.array(z.string()).optional(), subject: z.string().optional(),
  plaintextBody: z.string().optional(), htmlBody: z.string().optional(),
  attachments: z.array(z.object({ filename: z.string().optional(), mimeType: z.string().optional() })).optional(),
});
type McpMessage = z.infer<typeof messageSchema>;
const threadSchema = z.object({ id: z.string().min(1), messages: z.array(messageSchema).optional() });
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SourceUnavailableError("Gmail MCP returned an invalid response.");
  return result.data;
}
function toMeta(m: McpMessage): MessageMeta {
  const at = new Date(m.date ?? 0);
  if (!Number.isFinite(at.getTime())) throw new SourceUnavailableError("Gmail MCP returned an invalid date.");
  return { id: m.id, threadId: m.threadId ?? m.id,
    ...participantFields(m.sender ?? "", m.toRecipients ?? [], m.ccRecipients ?? []),
    at: at.toISOString(), labelIds: m.labelIds ?? [] };
}
function draftMeta(d: McpMessage): MessageMeta {
  const meta = toMeta({ ...d, id: `d-${d.id}` });
  const bcc = bccField(d.bccRecipients ?? []);
  return { ...meta, labelIds: [...new Set([...meta.labelIds, "DRAFT"])], ...(bcc !== undefined ? { bcc } : {}), ...(d.messageId ? { draftMessageId: d.messageId } : {}) };
}
const sameAddresses = (a: Addr[], b: Addr[]): boolean => JSON.stringify([...new Set(a.map((x) => x.address))].sort()) === JSON.stringify([...new Set(b.map((x) => x.address))].sort());
/**
 * The check of the original email on the MCP path. Google's tools give no reply headers in a metadata view, get_thread leaves drafts
 * out, and Google does not document a search for a Message-ID. So each step reads the Gmail API, with the read-only token that also reads attachments.
 * Google does not say that both paths have the same draft IDs. So more than the draft ID must show that both answers are the same draft:
 * the message ID, or else the thread ID, or else a recipient. Google leaves out the sender and the message ID in the list of drafts, and
 * the thread ID in get_draft. A field that the MCP answer does not have proves nothing. A field with another value means another draft.
 * When only the sender is left, `threadOf` asks MCP for the thread ID of the draft. Without a proof, Warden holds the draft back.
 */
export const mcpOrigins = (api: DraftOriginSource, threadOf: (draftId: string, messageId: string) => Promise<string | null>): DraftOriginSource => ({
  ...api,
  headers: async (draft, spend) => {
    const found = await api.headers(draft, spend);
    if (!found || !draft.id.startsWith("d-")) return found;
    if (draft.draftMessageId !== undefined) return found.id === draft.draftMessageId ? found : null;
    const lists: Array<[Addr[], Addr[]]> = [[draft.to, found.to], [draft.cc, found.cc], [draft.bcc ?? [], found.bcc ?? []]];
    const given = lists.filter(([mcp]) => mcp.length);
    // toMeta uses the ID of the draft when the MCP answer has no thread ID.
    const threadGiven = draft.threadId !== draft.id;
    if (threadGiven && draft.threadId !== found.threadId || draft.from && draft.from.address !== found.from?.address || !given.every(([mcp, other]) => sameAddresses(mcp, other))) return null;
    if (threadGiven || given.length) return found;
    const [messageId, ...more] = found.origin?.messageId.flatMap(messageIds) ?? [];
    return messageId !== undefined && !more.length && await threadOf(draft.id, messageId) === found.threadId ? found : null;
  },
});
const cursorSchema = z.object({ t: z.string().nullable(), d: z.string().nullable() });

/** both lists share a bounded page, because search_threads excludes drafts. */
export class GmailMcpAdapter implements GmailAdapter {
  readonly path = "mcp" as const;
  readonly marksSpam = false;
  constructor(private readonly upstream: UpstreamMcp, private readonly ensureReady: () => Promise<void>) {}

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
      threads.push(...(r.threads ?? []).map((t) => ({ id: t.id, messages: (t.messages ?? []).map(toMeta) })));
      cursor.t = r.nextPageToken || null;
    }
    const remaining = size - threads.length;
    if (cursor.d !== null && remaining > 0) {
      const response = await this.call("list_drafts", { query: q, pageSize: remaining, view: "DRAFT_VIEW_METADATA_ONLY",
        ...(cursor.d ? { pageToken: cursor.d } : {}) });
      const r = parse(z.object({ drafts: z.array(messageSchema).optional(), nextPageToken: z.string().optional() }), response);
      if ((r.drafts?.length ?? 0) > remaining) throw new SourceUnavailableError("Gmail exceeded the requested page size.");
      threads.push(...(r.drafts ?? []).map((d) => { const m = draftMeta(d); return { id: m.threadId, messages: [m] }; }));
      cursor.d = r.nextPageToken || null;
    }
    return { threads, next: cursor.t !== null || cursor.d !== null ? Buffer.from(JSON.stringify(cursor)).toString("base64url") : null };
  }

  async thread(id: string): Promise<ThreadMeta | null> {
    // A draft locator stays internal. Metadata retains the real Gmail thread ID for the response.
    if (id.startsWith("d-")) {
      const response = await this.call("get_draft", { draftId: id.slice(2), messageFormat: "METADATA_ONLY" }, true);
      if (response === null) return null;
      const draft = parse(messageSchema, response);
      const message = draftMeta(draft);
      const regular = message.threadId === message.id ? null : await this.thread(message.threadId);
      const messages = [...new Map([...(regular?.messages ?? []).filter((m) => m.id !== draft.messageId), message].map((m) => [m.id, m])).values()];
      return { id: message.threadId, messages };
    }
    const response = await this.call("get_thread", { threadId: id, messageFormat: "METADATA_ONLY" }, true);
    if (response === null) return null;
    const r = parse(threadSchema, response);
    return { id: r.id, messages: (r.messages ?? []).map(toMeta) };
  }

  /** The thread ID of a draft, from the list of drafts. get_draft does not give it. Without the search for a Message-ID, there is no result. null: the list does not have the draft or its thread ID. */
  async draftThread(draftId: string, messageId: string): Promise<string | null> {
    const response = await this.call("list_drafts", { query: `rfc822msgid:${messageId.slice(1, -1)}`, pageSize: 10, view: "DRAFT_VIEW_METADATA_ONLY" });
    const r = parse(z.object({ drafts: z.array(messageSchema).optional() }), response);
    return r.drafts?.find((d) => `d-${d.id}` === draftId)?.threadId ?? null;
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

  async body(messageId: string): Promise<MessageBody | null> {
    const response = messageId.startsWith("d-")
      ? await this.call("get_draft", { draftId: messageId.slice(2), messageFormat: "FULL_CONTENT" }, true)
      : await this.call("get_message", { messageId, messageFormat: "FULL_CONTENT" }, true);
    if (response === null) return null;
    const m = parse(messageSchema, response);
    if (m.id !== (messageId.startsWith("d-") ? messageId.slice(2) : messageId)) throw new SourceUnavailableError("Gmail MCP returned another message.");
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
