import { z } from "zod";
import type { UpstreamMcp } from "../../upstream/mcp.js";
import { UpstreamToolNotFoundError } from "../../upstream/mcp.js";
import { SourceUnavailableError } from "../types.js";
import { participantFields, type Addr, type GmailAdapter, type MessageBody, type MessageMeta, type ThreadMeta } from "./adapter.js";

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
const threadSchema = z.object({ id: z.string().min(1), messages: z.array(messageSchema).optional() });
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
    return { ...meta, labelIds: [...new Set([...meta.labelIds, "DRAFT"])] };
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
      threads.push(...(r.threads ?? []).map((t) => ({ id: t.id, messages: (t.messages ?? []).map(this.toMeta) })));
      cursor.t = r.nextPageToken || null;
    }
    const remaining = size - threads.length;
    if (cursor.d !== null && remaining > 0) {
      const response = await this.call("list_drafts", { query: q, pageSize: remaining, view: "DRAFT_VIEW_METADATA_ONLY",
        ...(cursor.d ? { pageToken: cursor.d } : {}) });
      const r = parse(z.object({ drafts: z.array(messageSchema).optional(), nextPageToken: z.string().optional() }), response);
      if ((r.drafts?.length ?? 0) > remaining) throw new SourceUnavailableError("Gmail exceeded the requested page size.");
      threads.push(...(r.drafts ?? []).map((d) => { const m = this.draftMeta(d); return { id: m.threadId, messages: [m] }; }));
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
