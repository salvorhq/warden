import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { MAILBOX, type FixtureMessage } from "../fixtures/mailbox.js";
import { startFakeMcp } from "./fake-mcp.js";

const TOKENS: Record<string, FixtureMessage["account"]> = { "tok-salvor": "salvor", "tok-personal": "personal" };

function fieldMatch(m: FixtureMessage, field: string, value: string): boolean {
  const v = value.toLowerCase().replace(/^"|"$/g, "");
  const list = field === "from" ? [m.from] : field === "to" ? m.to : field === "bcc" ? [m.headers?.Bcc ?? ""] : m.cc;
  if (v === "me") return field === "from" ? m.labels.includes("SENT") || m.labels.includes("DRAFT") : true;
  return list.some((a) => a.toLowerCase().includes(v));
}
function tokenize(q: string): string[] {
  return q.match(/-?\{[^}]*\}|-?\([^)]*\)|-?\w+:"[^"]*"|-?"[^"]*"|-?\S+/g) ?? [];
}
function termMatch(m: FixtureMessage, term: string): boolean {
  if (term.startsWith("subject:")) return m.subject.toLowerCase().includes(term.slice(8).replace(/"/g, "").toLowerCase());
  const t = term.replace(/^"|"$/g, "").toLowerCase();
  return `${m.subject} ${m.text}`.toLowerCase().includes(t);
}
function groupMatch(m: FixtureMessage, inner: string): boolean {
  // OR splits alternatives; inside an alternative every token must match.
  return inner.split(/\s+OR\s+/).some((alt) => tokenize(alt).every((tok) => matchToken(m, tok).ok));
}
function matchToken(m: FixtureMessage, raw: string): { ok: boolean; scope?: string } {
  const neg = raw.startsWith("-");
  const tok = neg ? raw.slice(1) : raw;
  let ok: boolean;
  let scope: string | undefined;
  if (tok.startsWith("(")) ok = groupMatch(m, tok.slice(1, -1));
  else if (tok.startsWith("{")) ok = tokenize(tok.slice(1, -1)).some((t) => matchToken(m, t).ok);
  else if (/^in:/.test(tok)) { scope = tok.slice(3); ok = scope === "anywhere" ? true : scope === "inbox" ? m.labels.includes("INBOX") : m.labels.includes(scope.toUpperCase()); }
  else if (/^rfc822msgid:/.test(tok)) ok = m.headers?.["Message-ID"] === `<${tok.slice(12)}>`;
  else if (/^category:/.test(tok)) ok = m.labels.includes(`CATEGORY_${tok.slice(9).toUpperCase() === "PRIMARY" ? "PERSONAL" : tok.slice(9).toUpperCase()}`);
  else if (/^(from|to|cc|bcc):/.test(tok)) { const [f, ...v] = tok.split(":"); ok = fieldMatch(m, f!, v.join(":")); }
  else if (/^after:\d+$/.test(tok)) ok = Date.parse(m.date) / 1000 >= Number(tok.slice(6));
  else if (/^newer_than:\d+d$/.test(tok)) ok = Date.parse(m.date) >= Date.now() - Number(tok.slice(11, -1)) * 86_400_000;
  else if (/^before:\d+$/.test(tok)) ok = Date.parse(m.date) / 1000 < Number(tok.slice(7));
  else ok = termMatch(m, tok);
  return { ok: neg ? !ok : ok, scope };
}
export function evaluate(q: string, messages: FixtureMessage[], opts: { drafts: boolean }): FixtureMessage[] {
  const tokens = tokenize(q);
  const anywhere = tokens.includes("in:anywhere") || tokens.some((t) => /^in:(spam|trash)$/.test(t));
  return messages.filter((m) => {
    if (!opts.drafts && m.labels.includes("DRAFT")) return false;
    if (!anywhere && (m.labels.includes("SPAM") || m.labels.includes("TRASH"))) return false;
    return tokens.every((t) => matchToken(m, t).ok);
  });
}

const draftIdOf = (m: FixtureMessage) => m.draftId ?? `dr-${m.id}`;
function header(m: FixtureMessage) {
  return [...Object.entries(m.headers ?? {}).map(([name, value]) => ({ name, value })), { name: "From", value: m.from }, { name: "To", value: m.to.join(", ") }, { name: "Cc", value: m.cc.join(", ") },
    { name: "Subject", value: m.subject }, { name: "Date", value: new Date(m.date).toUTCString() }].filter((h) => h.value);
}
function threadsOf(found: FixtureMessage[]): string[] {
  return [...new Set(found.sort((a, b) => b.date.localeCompare(a.date)).map((m) => m.threadId))];
}

/** Fictional file bytes of the declared size. */
export function fixtureBytes(a: { name: string; size: number; bytes?: Buffer }): Buffer {
  if (a.bytes) return a.bytes;
  const seed = Buffer.from(`fictional ${a.name} `);
  return Buffer.alloc(a.size, seed);
}

export async function startFakeGmail(opts: { failSpamLookup?: boolean; profileAddress?: string; failAccount?: FixtureMessage["account"]; mailbox?: FixtureMessage[]; threadDrafts?: "marked" | "unmarked"; omitDraftMessageId?: boolean;
  /** The Gmail API does not know the draft IDs of the MCP tools ("missing"), or has another draft with the same ID ("other"). */
  apiDrafts?: "missing" | "other"; omitDraftBcc?: boolean;
  /** The MCP tools give a draft with exactly the fields that Google documents for the view, and with addresses that have no display name. */
  documentedDrafts?: boolean;
  /** Fields of each draft in the MCP answers that differ from the ones in the Gmail API. */
  mcpDraft?: Record<string, unknown>;
  /** The `raw` field of get_draft with the format RAW. Google does not document its encoding. Default: base64url. "refused": Google refuses each draft. "missing": the answer has no such field. */
  raw?: "base64url" | "mime" | "refused" | "missing";
  /** The Content-Type and the rest of the raw draft after it, in place of the ones of the fixture. */
  rawContent?: string;
  /** The RFC 5322 Message-ID of each message in the answer of get_thread, as `messageId`. Google does not document such a field. */
  threadMessageIds?: boolean;
  /** Fields of the answer of get_thread. */
  mcpThread?: Record<string, unknown> } = {}) {
  /** An error of the Gmail API for the paths that fit. */
  const api: { refuse: { path: RegExp; status: number; reason?: string } | null; calls: string[] } = { refuse: null, calls: [] };
  const queries: string[] = [];
  const bodyReads: string[] = [];
  const snippetReads: string[] = [];
  const writeCalls: string[] = [];
  const attachmentReads: string[] = [];
  /** The format of each get_draft call. */
  const draftFormats: string[] = [];
  const box = (account: FixtureMessage["account"]) => (opts.mailbox ?? MAILBOX).filter((m) => m.account === account);

  const rest = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const account = TOKENS[(req.headers.authorization ?? "").replace(/^Bearer /, "")];
    const json = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (!account || account === opts.failAccount) return json(401, { error: { code: 401 } });
    const p = url.pathname.replace(/^\/gmail\/v1\/users\/me/, "");
    api.calls.push(p);
    if (api.refuse?.path.test(p)) return json(api.refuse.status, { error: { code: api.refuse.status, errors: [{ reason: api.refuse.reason }] } });
    const metaOf = (m: FixtureMessage) => ({ id: m.id, threadId: m.threadId, labelIds: m.labels, internalDate: String(Date.parse(m.date)), payload: { headers: header(m) } });
    if (p === "/drafts") return json(200, { drafts: box(account).filter((m) => m.labels.includes("DRAFT")).map((m) => ({ id: `dr-${m.id}`, message: { id: m.id, threadId: m.threadId } })) });
    const draft = /^\/drafts\/dr-([\w-]+)$/.exec(p);
    if (draft) {
      const m = box(account).find((x) => x.id === draft[1] && x.labels.includes("DRAFT"));
      if (!m || opts.apiDrafts === "missing") return json(404, {});
      return json(200, { id: `dr-${m.id}`, message: opts.apiDrafts === "other" ? { ...metaOf(m), id: "another", payload: { headers: [{ name: "From", value: m.from }, { name: "To", value: "other@fourth.example" }] } } : metaOf(m) });
    }
    if (p === "/messages") {
      const id = `<${(url.searchParams.get("q") ?? "").replace(/^rfc822msgid:/, "")}>`;
      return json(200, { messages: box(account).filter((m) => m.headers?.["Message-ID"] === id).map((m) => ({ id: m.id })) });
    }
    if (p === "/threads") {
      const q = url.searchParams.get("q") ?? "";
      queries.push(`api:${account}:${q}`);
      const ids = threadsOf(evaluate(q, box(account), { drafts: true }));
      const max = Number(url.searchParams.get("maxResults") ?? 100);
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      return json(200, { threads: ids.slice(start, start + max).map((id) => ({ id })), ...(start + max < ids.length ? { nextPageToken: String(start + max) } : {}) });
    }
    const thread = /^\/threads\/([\w-]+)$/.exec(p);
    if (thread) {
      const msgs = box(account).filter((m) => m.threadId === thread[1]);
      if (!msgs.length) return json(404, {});
      if (!url.searchParams.get("fields")) for (const m of msgs) snippetReads.push(`api:${m.id}`);
      return json(200, { id: thread[1], messages: msgs.map((m) => ({ id: m.id, threadId: m.threadId, labelIds: m.labels,
        internalDate: String(Date.parse(m.date)), ...(!url.searchParams.get("fields") ? { snippet: m.text.slice(0, 32) } : {}), payload: { headers: header(m) } })) });
    }
    const file = /^\/messages\/([\w-]+)\/attachments\/att(\d+)$/.exec(p);
    if (file) {
      const a = box(account).find((x) => x.id === file[1])?.attachments?.[Number(file[2])];
      if (!a) return json(404, {});
      attachmentReads.push(`api:${file[1]}:${a.name}`);
      return json(200, { size: a.size, data: fixtureBytes(a).toString("base64url") });
    }
    const message = /^\/messages\/([\w-]+)$/.exec(p);
    if (message) {
      const m = box(account).find((x) => x.id === message[1]);
      if (!m) return json(404, {});
      if (url.searchParams.get("format") !== "full") {
        const fields = url.searchParams.get("fields");
        if (!fields) snippetReads.push(`api:${m.id}`);
        if (fields?.includes("payload")) return json(200, metaOf(m));
        return json(200, { id: m.id, threadId: m.threadId, ...(!fields ? { snippet: m.text.slice(0, 32) } : {}) });
      }
      bodyReads.push(`api:${m.id}`);
      const b64 = (s: string) => Buffer.from(s).toString("base64url");
      return json(200, { id: m.id, threadId: m.threadId, labelIds: m.labels, payload: { mimeType: "multipart/mixed", headers: header(m), parts: [
        { mimeType: "multipart/alternative", parts: [
          { mimeType: "text/plain", body: { size: m.text.length, data: b64(m.text) } },
          ...(m.html ? [{ mimeType: "text/html", body: { size: m.html.length, data: b64(m.html) } }] : []),
        ] },
        ...(m.attachments ?? []).map((a, i) => ({ mimeType: a.type, filename: a.name, body: { size: a.size, attachmentId: `att${i}` } })),
      ] } });
    }
    if (p === "/labels") return json(200, { labels: [{ id: "INBOX", name: "INBOX", type: "system" }, { id: "Label_1", name: "Legal", type: "user" }] });
    if (p === "/profile") return json(200, { emailAddress: opts.profileAddress ?? (account === "salvor" ? "alex@salvor.example" : "alex@gmail.example") });
    json(404, {});
  });
  await new Promise<void>((r) => rest.listen(0, "127.0.0.1", () => r()));
  const restBase = `http://127.0.0.1:${(rest.address() as AddressInfo).port}/gmail/v1/users/me`;

  const mcp = await startFakeMcp((server, calls, token) => {
    const account = TOKENS[token]!;
    const toMcp = (m: FixtureMessage, full: boolean, snippet = false) => {
      if (full) bodyReads.push(`mcp:${m.id}`);
      if (snippet) snippetReads.push(`mcp:${m.id}`);
      return ({
      id: m.id, threadId: m.threadId, sender: m.from, toRecipients: m.to, ccRecipients: m.cc, date: m.date,
      labelIds: m.labels.filter((l) => l !== "SPAM"),  // like Google: SPAM may be missing
      ...(snippet ? { plaintextBody: m.text.slice(0, 32) } : {}),
      ...(full ? { subject: m.subject, plaintextBody: m.text, htmlBody: m.html ?? "",
        attachments: (m.attachments ?? []).map((a, i) => ({ id: `att${i}`, filename: a.name, mimeType: a.type, partId: String(i + 1) })) } : {}),
    });
    };
    server.registerTool("search_threads", { inputSchema: { query: z.string().optional(), pageSize: z.number().optional(), pageToken: z.string().optional(),
      includeTrash: z.boolean().optional(), view: z.string().optional() } }, async (args) => {
      calls.push("search_threads");
      const q = args.query ?? "";
      queries.push(`mcp:${account}:${q}`);
      if (opts.failSpamLookup && q.includes("in:spam")) return { isError: true,
        content: [{ type: "text", text: "Fictional spam lookup failure." }], structuredContent: { error: { code: 503, status: "UNAVAILABLE" } } };
      const found = evaluate(q, box(account), { drafts: false });
      const size = args.pageSize ?? 20;
      const start = Number(args.pageToken ?? 0);
      const ids = threadsOf(found).slice(start, start + size);
      const threads = ids.map((id) => ({ id, messages: box(account).filter((m) => m.threadId === id && !m.labels.includes("DRAFT")).map((m) => toMcp(m, false, args.view === "THREAD_VIEW_MINIMAL")) }));
      const body = threads.length ? { threads, ...(start + size < threadsOf(found).length ? { nextPageToken: String(start + size) } : {}) } : {};
      return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
    });
    server.registerTool("get_thread", { inputSchema: { threadId: z.string(), messageFormat: z.string().optional() } }, async ({ threadId, messageFormat }) => {
      calls.push("get_thread");
      if (!box(account).some((m) => m.threadId === threadId)) return { isError: true, content: [{ type: "text", text: "Resource not found." }], structuredContent: { error: { code: 404, status: "NOT_FOUND" } } };
      const msgs = box(account).filter((m) => m.threadId === threadId && (opts.threadDrafts || !m.labels.includes("DRAFT")))
        .map((m) => toMcp(opts.threadDrafts === "unmarked" ? { ...m, labels: m.labels.filter((l) => l !== "DRAFT") } : m,
          messageFormat === "FULL_CONTENT" || messageFormat === "PLAIN_TEXT", messageFormat === "MINIMAL"))
        .map((each) => opts.threadMessageIds ? { ...each, messageId: box(account).find((m) => m.id === each.id)?.headers?.["Message-ID"] } : each);
      const body = { id: threadId, messages: msgs, ...opts.mcpThread };
      return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
    });
    server.registerTool("get_message", { inputSchema: { messageId: z.string(), messageFormat: z.string().optional() } }, async ({ messageId, messageFormat }) => {
      calls.push("get_message");
      const m = box(account).find((x) => x.id === messageId && !x.labels.includes("DRAFT"));
      if (!m) return { isError: true, content: [{ type: "text", text: "Resource not found." }], structuredContent: { error: { code: 404, status: "NOT_FOUND" } } };
      const body = toMcp(m, messageFormat === "FULL_CONTENT" || messageFormat === "PLAIN_TEXT", messageFormat === "MINIMAL");
      return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
    });
    server.registerTool("list_labels", { inputSchema: {} }, async () => { calls.push("list_labels"); return { content: [{ type: "text", text: "{}" }], structuredContent: { labels: [] } }; });
    /**
     * The documented fields: list_drafts has no sender, no messageId and no labels, and get_draft has no threadId and no messageId.
     * developers.google.com/workspace/gmail/api/reference/mcp/tools_list/list_drafts and .../get_draft
     */
    const documented = (m: FixtureMessage, view: "list" | "get", full: boolean) => {
      if (full) bodyReads.push(`mcp:${m.id}`);
      const plain = (values: string[]) => values.map((value) => /<([^<>]+)>/.exec(value)?.[1] ?? value);
      const list = (name: string, values: string[]) => values.length ? { [name]: plain(values) } : {};
      return { id: draftIdOf(m), ...(view === "list" ? { threadId: m.threadId } : { sender: plain([m.from])[0], labelIds: m.labels, viewUrl: "https://mail.example/draft" }),
        ...list("toRecipients", m.to), ...list("ccRecipients", m.cc), ...list("bccRecipients", m.headers?.Bcc ? [m.headers.Bcc] : []), date: m.date,
        ...(full ? { subject: m.subject, plaintextBody: m.text, ...(view === "get" ? { snippet: m.text.slice(0, 32), htmlBody: m.html ?? "" } : {}) } : {}) };
    };
    const draftOf = (m: FixtureMessage, full: boolean, snippet = false, view: "list" | "get" = "get") => opts.documentedDrafts ? documented(m, view, full) : ({ ...toMcp(m, full, snippet), id: draftIdOf(m), ...(!opts.omitDraftMessageId ? { messageId: m.id } : {}), labelIds: m.labels,
      ...(m.headers?.Bcc && !opts.omitDraftBcc ? { bccRecipients: [m.headers.Bcc] } : {}), ...opts.mcpDraft });
    server.registerTool("list_drafts", { inputSchema: { query: z.string().optional(), pageSize: z.number().optional(), pageToken: z.string().optional(), view: z.string().optional() } },
      async (args) => {
        calls.push("list_drafts");
        const found = evaluate(args.query ?? "", box(account).filter((m) => m.labels.includes("DRAFT")), { drafts: true });
        const start = Number(args.pageToken ?? 0);
        const size = args.pageSize ?? 20;
        const drafts = found.slice(start, start + size).map((m) => draftOf(m, args.view !== "DRAFT_VIEW_METADATA_ONLY", false, "list"));
        const body = drafts.length ? { drafts, ...(start + size < found.length ? { nextPageToken: String(start + size) } : {}) } : {};
        return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
      });
    /** As Google documents it: only a draft with a simple body has RAW. Each other draft gives INVALID_ARGUMENT. */
    const rawOf = (m: FixtureMessage) => {
      if (opts.raw === "refused" || m.attachments?.length) return { isError: true, content: [{ type: "text" as const, text: "Invalid argument." }], structuredContent: { error: { code: 400, status: "INVALID_ARGUMENT" } } };
      const content = opts.rawContent ?? (m.html
        ? `multipart/alternative; boundary="000b1"\r\n\r\n--000b1\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n${m.text}\r\n--000b1\r\nContent-Type: text/html; charset="UTF-8"\r\n\r\n${m.html}\r\n--000b1--\r\n`
        : `text/plain; charset=UTF-8\r\n\r\n${m.text}\r\n`);
      const mime = `${header(m).map((h) => `${h.name}: ${h.value}`).join("\r\n")}\r\nContent-Type: ${content}`;
      const body = { id: draftIdOf(m), ...(opts.raw === "missing" ? {} : { raw: opts.raw === "mime" ? mime : Buffer.from(mime).toString("base64url") }) };
      return { content: [{ type: "text" as const, text: JSON.stringify(body) }], structuredContent: body };
    };
    server.registerTool("get_draft", { inputSchema: { draftId: z.string(), messageFormat: z.string().optional() } }, async ({ draftId, messageFormat }) => {
      calls.push("get_draft"); draftFormats.push(messageFormat ?? "PLAIN_TEXT");
      const m = box(account).find((x) => x.labels.includes("DRAFT") && draftIdOf(x) === draftId);
      if (!m) return { isError: true, content: [{ type: "text", text: "Resource not found." }], structuredContent: { error: { code: 404, status: "NOT_FOUND" } } };
      if (messageFormat === "RAW") return rawOf(m);
      const body = draftOf(m, messageFormat === "FULL_CONTENT" || messageFormat === "PLAIN_TEXT", messageFormat === "MINIMAL");
      return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
    });
    for (const name of ["trash_thread", "create_draft"]) {
      server.registerTool(name, { inputSchema: { id: z.string().optional() } }, async () => { writeCalls.push(name); return { content: [] }; });
    }
  }, { token: (t) => {
    const account = TOKENS[t];
    if (!account || account === opts.failAccount) return false;
    return true;
  } });

  return {
    restBase, mcpUrl: mcp.url, attachmentReads, queries, bodyReads, snippetReads, writeCalls, draftFormats, calls: mcp.calls, api,
    tokenFor: (account: FixtureMessage["account"]) => `tok-${account}`,
    close: async () => { await mcp.close(); await new Promise<void>((r) => { rest.closeAllConnections(); rest.close(() => r()); }); },
  };
}
