import { z } from "zod";
import type { CallGuard, UpstreamMcp } from "../../upstream/mcp.js";
import { UpstreamToolNotFoundError, UpstreamToolRefusedError } from "../../upstream/mcp.js";
import { SourceUnavailableError } from "../types.js";
import { messageIds } from "../../gmail/mime.js";
import { MCP_UNITS, OriginUnresolvedError, OverBudgetError, RawListsFilesError, RawUnavailableError, type DraftOriginSource, type Spend } from "./draft-origins.js";
import { MAX_MATCHES } from "../../gmail/api.js";
import { originalPeople, SEARCH_CHARACTERS } from "./gmail-api.js";
import { rawReplyHeaders } from "./raw-draft.js";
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
/** The answer of the search for a Message-ID. Google gives `omittedContent` only when it left a thread out. */
const lookupSchema = z.object({ threads: z.array(threadSchema).optional(), nextPageToken: z.string().optional(), omittedContent: z.unknown().optional(),
  resultCountEstimate: z.union([z.string(), z.number()]).nullish() });
/** An answer with the format RAW. Google documents only `raw`. */
const rawSchema = z.object({ id: z.string().optional(), raw: z.string().optional(), attachments: z.array(z.unknown()).nullish() });
/**
 * A link that Warden did not read yet, as an empty reply header. replyHeaders() gives the real headers. Without them, Warden holds the draft back.
 */
const UNREAD_LINK = { messageId: [], inReplyTo: [""], references: [], complete: true, people: null, draftPeople: null };
/** An email of the thread of a draft. No tool of Google documents its Message-ID. An answer that has one lets Warden compare it with the reply headers. */
function originalMeta(m: McpMessage): MessageMeta {
  const people = m.sender ? originalPeople([m.sender, ...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])]) : null;
  // Another draft of the thread: its Bcc counts, and it can have no sender in the answer.
  const draftPeople = originalPeople([...(m.sender ? [m.sender] : []), ...(m.toRecipients ?? []), ...(m.ccRecipients ?? []), ...(m.bccRecipients ?? [])]);
  return { ...toMeta(m), origin: { messageId: messageIds(m.messageId ?? ""), inReplyTo: [], references: [], complete: false, people, draftPeople } };
}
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
/** The content of an email or a draft, from an answer with the format FULL_CONTENT. */
function bodyOf(messageId: string, response: unknown): MessageBody {
  const m = parse(messageSchema, response);
  if (m.id !== (messageId.startsWith("d-") ? messageId.slice(2) : messageId)) throw new SourceUnavailableError("Gmail MCP returned another message.");
  return { id: messageId, subject: m.subject ?? "", text: m.plaintextBody ?? "", html: m.htmlBody || null,
    attachments: (m.attachments ?? []).map((a) => ({ name: a.filename ?? "attachment", type: a.mimeType ?? "application/octet-stream", size: null })) };
}
const sameAddresses = (a: Addr[], b: Addr[]): boolean => JSON.stringify([...new Set(a.map((x) => x.address))].sort()) === JSON.stringify([...new Set(b.map((x) => x.address))].sort());
/**
 * The check of the original email on the MCP path of self-hosted Warden. Warden Cloud uses GmailMcpAdapter.origins().
 * Google's tools give no reply headers in a metadata view, get_thread leaves drafts
 * out, and no answer has the Message-ID of an email. So each step reads the Gmail API, with the read-only token that also reads attachments.
 * Google does not say that both paths have the same draft IDs. So more than the draft ID must show that both answers are the same draft:
 * the message ID, the thread ID or a recipient. Google leaves out the sender and the message ID in the list of drafts, and the thread ID
 * in get_draft. A field that the MCP answer does not have proves nothing. A field with another value means another draft, also next to the
 * same message ID, and a field that Warden cannot read can be such a field. When only the sender is left, there is no proof, and Warden
 * holds the draft back. It does not ask list_drafts for the thread ID: Google counts 600 units for it, more than the budget of a call.
 */
export const mcpOrigins = (api: DraftOriginSource): DraftOriginSource => ({
  ...api,
  headers: async (draft, spend) => {
    const found = await api.headers(draft, spend);
    if (!found || !draft.id.startsWith("d-")) return found;
    if (!draft.participantsValid || draft.bcc === null) return null;
    const lists: Array<[Addr[], Addr[]]> = [[draft.to, found.to], [draft.cc, found.cc], [draft.bcc ?? [], found.bcc ?? []]];
    const given = lists.filter(([mcp]) => mcp.length);
    // toMeta uses the ID of the draft when the MCP answer has no thread ID.
    const threadGiven = draft.threadId !== draft.id;
    const idGiven = draft.draftMessageId !== undefined;
    if (idGiven && draft.draftMessageId !== found.id || threadGiven && draft.threadId !== found.threadId
      || draft.from && draft.from.address !== found.from?.address || !given.every(([mcp, other]) => sameAddresses(mcp, other))) return null;
    return idGiven || threadGiven || given.length ? found : null;
  },
});
const cursorSchema = z.object({ t: z.string().nullable(), d: z.string().nullable() });

/** both lists share a bounded page, because search_threads excludes drafts. */
export class GmailMcpAdapter implements GmailAdapter {
  readonly path = "mcp" as const;
  readonly marksSpam = false;
  constructor(private readonly upstream: UpstreamMcp, private readonly ensureReady: () => Promise<void>) {}

  private async call(name: (typeof GMAIL_ALLOWLIST)[number], args: Record<string, unknown>, allowMissing = false, guard?: CallGuard): Promise<Record<string, unknown> | null> {
    await this.ensureReady();
    try { return await this.upstream.call(name, args, guard); }
    catch (error) {
      if (error instanceof OverBudgetError) throw error;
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

  async search(q: string, opts: { pageToken?: string; pageSize: number; draftQuery?: string }): Promise<{ threads: ThreadMeta[]; next: string | null }> {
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
      const response = await this.call("list_drafts", { query: opts.draftQuery ?? q, pageSize: remaining, view: "DRAFT_VIEW_METADATA_ONLY",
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

  /**
   * The lookups for the original email of a draft in Warden Cloud, with MCP calls only. `spend` runs right before each tool request, also
   * before a retry. No session opens for a request that does not fit in the budget.
   * search() uses the operator `rfc822msgid:` that Google documents for search_threads. Nobody checked it with a live Gmail account yet.
   */
  origins(): DraftOriginSource {
    const read = async (name: "get_draft" | "get_message" | "get_thread" | "search_threads", args: Record<string, unknown>, units: number, spend: Spend) =>
      this.call(name, args, true, { open: () => spend(units, true), send: () => spend(units) });
    /** INVALID_ARGUMENT: a retry gives the same answer. Each other error can be temporary. */
    const refused = (error: unknown) => error instanceof SourceUnavailableError && error.cause instanceof UpstreamToolRefusedError;
    return {
      headers: async (draft, spend) => {
        if (!draft.id.startsWith("d-")) return null;
        const response = await read("get_draft", { draftId: draft.id.slice(2), messageFormat: "METADATA_ONLY" }, MCP_UNITS.draft, spend);
        if (response === null) return null;
        const found = parse(messageSchema, response);
        if (found.id !== draft.id.slice(2)) throw new SourceUnavailableError("Gmail MCP returned another draft.");
        // draftMeta uses the ID of the draft when there is no thread ID. Google documents the thread ID only for list_drafts.
        const known = draft.threadId === draft.id ? undefined : draft.threadId;
        const threadId = found.threadId ?? known;
        if (!threadId || known && threadId !== known) return null;
        // Google gives no RAW for a draft with an attachment. A RAW next to this list would not be the whole draft.
        return { ...draftMeta({ ...found, threadId }), origin: UNREAD_LINK, ...(found.attachments?.length ? { listsFiles: true as const } : {}) };
      },
      replyHeaders: async (draft, spend) => {
        let response: Record<string, unknown> | null;
        // Google gives INVALID_ARGUMENT for a draft that has no RAW, such as one with an attachment.
        try { response = await read("get_draft", { draftId: draft.id.slice(2), messageFormat: "RAW" }, MCP_UNITS.draft, spend); }
        catch (error) { throw refused(error) ? new RawUnavailableError() : error; }
        const found = rawSchema.safeParse(response);
        if (found.success && found.data.id === draft.id.slice(2) && found.data.raw === undefined) throw new RawUnavailableError();
        const same = found.success && (found.data.id ?? draft.id.slice(2)) === draft.id.slice(2);
        if (same && found.data.attachments?.length) throw new RawListsFilesError();
        // Another draft, no raw text, a file or a broken structure: nobody knows if the draft names an email outside its thread.
        const headers = same && found.data.raw && !draft.listsFiles ? rawReplyHeaders(found.data.raw) : "malformed";
        if (typeof headers === "string") throw new OriginUnresolvedError();
        return { headers, raw: found.data!.raw! };
      },
      message: async (id, spend) => {
        const response = await read("get_message", { messageId: id, messageFormat: "METADATA_ONLY" }, MCP_UNITS.message, spend);
        if (response === null) return null;
        const found = parse(messageSchema, response);
        if (found.id !== id) throw new SourceUnavailableError("Gmail MCP returned another message.");
        return originalMeta(found);
      },
      content: async (draft, spend) => {
        const response = await read("get_draft", { draftId: draft.id.slice(2), messageFormat: "FULL_CONTENT" }, MCP_UNITS.draft, spend);
        return response === null ? null : { ...bodyOf(draft.id, response), draft: draftMeta(parse(messageSchema, response)) };
      },
      thread: async (threadId, spend) => {
        const response = await read("get_thread", { threadId, messageFormat: "METADATA_ONLY" }, MCP_UNITS.thread, spend);
        if (response === null) return null;
        const found = parse(threadSchema.extend({ messageCount: z.number().nullish() }), response);
        if (found.id !== threadId) throw new SourceUnavailableError("Gmail MCP returned another thread.");
        const messages = found.messages ?? [];
        // Google does not say if the count has the draft. More than one missing message can be an original that Warden does not see.
        if ((found.messageCount ?? 0) > messages.length + 1) throw new OriginUnresolvedError();
        return messages.map(originalMeta);
      },
      search: async (id, spend) => {
        // Such an ID can change the meaning of the search, and the answer has no Message-ID to compare.
        if (SEARCH_CHARACTERS.test(id)) throw new OriginUnresolvedError();
        let response: Record<string, unknown> | null;
        try {
          response = await read("search_threads", { query: `in:anywhere rfc822msgid:${id.slice(1, -1)}`, pageSize: MAX_MATCHES,
            includeTrash: true, view: "THREAD_VIEW_METADATA_ONLY" }, MCP_UNITS.search, spend);
        } catch (error) { throw refused(error) ? new OriginUnresolvedError() : error; }
        const found = parse(lookupSchema, response);
        const threads = found.threads ?? [];
        // An answer that leaves a thread out is no empty result. More than MAX_MATCHES threads is not a clear original.
        if (found.omittedContent != null || found.nextPageToken || threads.length > MAX_MATCHES || !threads.length && Number(found.resultCountEstimate ?? 0) !== 0) throw new OriginUnresolvedError();
        return threads.map((t) => ({ id: t.id, messages: (t.messages ?? []).map(originalMeta) }));
      },
      // search() does this.
      byMessageId: async () => null,
      // get_thread leaves drafts out, so nothing needs the list.
      drafts: async () => { throw new OriginUnresolvedError(); },
    };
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
    return response === null ? null : bodyOf(messageId, response);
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
