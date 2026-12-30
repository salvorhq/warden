/**
 * A fake Google for the hosted no-storage tests (review B1, B2, M11). It is a fetch function: the tests pass it as
 * AppOptions.googleFetch, so every Google request of the real connectors goes through it. Each upstream field holds a
 * canary string, so a test can look for it in every table of the database.
 */
import { randomBytes } from "node:crypto";
import { GMAIL_ALLOWLIST } from "../../src/messages/email/gmail-mcp.js";
import { CALENDAR_MCP_ALLOWLIST } from "../../src/calendar/mcp-api.js";
import { DRIVE_MCP_ALLOWLIST } from "../../src/drive/mcp-api.js";

export const canary = (label: string) => `CANARY${label}${randomBytes(4).toString("hex")}`;

export const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
export const CALENDAR = "https://www.googleapis.com/calendar/v3";
export const DRIVE = "https://www.googleapis.com/drive/v3";
/** Google's Workspace MCP servers. The fake records a tool call as `<server>/<tool>?<argument>=<value>`. */
export const GMAIL_MCP = "https://gmailmcp.googleapis.com/mcp/v1";
export const CALENDAR_MCP = "https://calendarmcp.googleapis.com/mcp/v1";
export const DRIVE_MCP = "https://drivemcp.googleapis.com/mcp/v1";
const MCP_TOOLS: Record<string, readonly string[]> = { [GMAIL_MCP]: GMAIL_ALLOWLIST, [CALENDAR_MCP]: CALENDAR_MCP_ALLOWLIST, [DRIVE_MCP]: DRIVE_MCP_ALLOWLIST };
/** True for a recorded call of this MCP tool. */
export const isTool = (url: string, tool: string): boolean => new URL(url).pathname === `/mcp/v1/${tool}`;
export const GOOGLE_HOSTS = new Set(["gmail.googleapis.com", "www.googleapis.com", "gmailmcp.googleapis.com", "calendarmcp.googleapis.com", "drivemcp.googleapis.com"]);

/** The fixed IDs. They are selectors, not upstream names, so they may be stored. */
export const IDS = { calendar: "team1@group.calendar.google.com", event: "evt1", file: "file1", folder: "fold1", upper: "upper1", root: "root0", message: "m1", thread: "t1", attachment: "a1", part: "1" };

export interface Canaries {
  owner: string; calendarName: string; calendarZone: string; eventTitle: string; eventPlace: string; eventText: string;
  attendeeName: string; attendeeEmail: string; organizerName: string;
  fileName: string; folderName: string; fileOwnerName: string; fileOwnerEmail: string; fileText: string;
  peer: string; peerName: string; subject: string; mailText: string; attachmentName: string; attachmentText: string;
  /** Gmail: an external To and an external Cc participant, besides the sender. */
  toPeer: string; toPeerName: string; ccPeer: string; ccPeerName: string;
  /** Drive: the parent of the file's folder, under My Drive. */
  upperName: string;
  /** Gmail: the second attachment of the duplicate fixture (same file name, another part). */
  secondText: string;
}

export function canaries(): Canaries {
  const mail = (label: string) => `${canary(label).toLowerCase()}@example.org`;
  return {
    owner: mail("owner"), calendarName: canary("calname"), calendarZone: "America/Argentina/Ushuaia", eventTitle: canary("eventtitle"),
    eventPlace: canary("eventplace"), eventText: canary("eventtext"), attendeeName: canary("attendeename"), attendeeEmail: mail("attendee"),
    organizerName: canary("organizername"), fileName: canary("filename"), folderName: canary("foldername"), fileOwnerName: canary("fileowner"),
    fileOwnerEmail: mail("fileowneremail"), fileText: canary("filetext"), peer: mail("peer"), peerName: canary("peername"), subject: canary("subject"),
    mailText: canary("mailtext"), attachmentName: `${canary("attname")}.pdf`, attachmentText: canary("attbytes"),
    toPeer: mail("topeer"), toPeerName: canary("topeername"), ccPeer: mail("ccpeer"), ccPeerName: canary("ccpeername"),
    upperName: canary("uppername"), secondText: canary("secondbytes"),
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

/** One attachment part of the fake message. */
/** `size`: the size field of the part. Absent: the text length. null: no size field. */
/** `contentId`: the X-Attachment-Id header of the part, as Gmail gives for each attachment. Absent: "f_<attachmentId>". */
/** `partId`: absent gives a part with no part ID. */
export interface FakePart { partId?: string; filename: string; attachmentId: string; text: string; size?: number | null; contentId?: string }
export interface FakeMail {
  from: string; to: string[]; cc: string[];
  /** The attachment parts as Google gives them now. A test can change or remove them between delivery and fetch. */
  parts: FakePart[];
  /** The message is gone (404). */
  gone: boolean;
  /** The message read answers with another message ID. */
  otherId: boolean;
  /** The attachment read answers with this size field instead of the right one. */
  attachmentSize?: number;
  /** The internalDate of the message. null: Gmail gives none. */
  internalDate: string | null;
  /** The attachment read answers with this HTTP error status instead of the bytes. */
  attachmentStatus?: number;
}
export interface FakeGoogle {
  fetch: typeof fetch;
  /** Every REST URL and MCP tool call (also tools/list) that reached this fake, in order. The MCP handshake is not in it. */
  calls: string[];
  /** Every REST write that reached this fake, in order: the method, the URL and the JSON metadata of the body. */
  writes: Array<{ method: string; url: URL; body: Record<string, unknown> }>;
  /** Calendar: the access role in the REST calendar list. The MCP list has none. */
  calendarRole: { value: string };
  c: Canaries;
  /** Gmail: the message as Google gives it now. A test can change it between delivery and fetch. */
  mail: FakeMail;
  /** Runs before each answer, with the URL: a test changes a rule or the account during a provider read. */
  during: { hook?: (url: URL) => void | Promise<void> };
  /** Replaces the result of an MCP tool call. undefined: the normal answer. */
  tool: { answer?: (tool: string, args: Record<string, unknown>) => Record<string, unknown> | undefined };
  /** Drive: the files and folders by ID, as Google gives them now. A test can move or change one during a read. */
  files: Record<string, Record<string, unknown>>;
}

/**
 * Options of the fake. `duplicate`: two attachments with the same file name in two parts (review round 1, section 5).
 * `messages`: this many messages, "m1" (IDS.message) to "mN", each alone in thread "t1" to "tN", with the same parts.
 */
export function fakeGoogle(c: Canaries = canaries(), o: { duplicate?: boolean; messages?: number } = {}): FakeGoogle {
  const count = o.messages ?? 1;
  const known = (id: string, prefix: string) => new RegExp(`^${prefix}([1-9][0-9]*)$`).test(id) && Number(id.slice(1)) <= count;
  const calls: string[] = [];
  const parts: FakePart[] = [{ partId: IDS.part, filename: c.attachmentName, attachmentId: IDS.attachment, text: c.attachmentText }];
  if (o.duplicate) parts.push({ partId: "2", filename: c.attachmentName, attachmentId: "a2", text: c.secondText });
  const mail: FakeMail = { from: `${c.peerName} <${c.peer}>`, to: [c.owner, `${c.toPeerName} <${c.toPeer}>`], cc: [`${c.ccPeerName} <${c.ccPeer}>`],
    parts, gone: false, otherId: false, internalDate: "1797242400000" };
  const writes: FakeGoogle["writes"] = [];
  const calendarRole = { value: "owner" };
  const during: FakeGoogle["during"] = {};
  const tool: FakeGoogle["tool"] = {};
  const headers = () => [
    { name: "From", value: mail.from },
    { name: "To", value: mail.to.join(", ") },
    ...(mail.cc.length ? [{ name: "Cc", value: mail.cc.join(", ") }] : []),
    { name: "Subject", value: c.subject },
    { name: "Date", value: "Mon, 14 Dec 2026 10:00:00 +0000" },
  ];
  const meta = (n = 1) => ({ id: mail.otherId ? "m-other" : `m${n}`, threadId: `t${n}`, labelIds: ["INBOX"], ...(mail.internalDate === null ? {} : { internalDate: mail.internalDate }), payload: { headers: headers() } });
  const full = (n = 1) => ({
    ...meta(n),
    payload: {
      mimeType: "multipart/mixed", headers: headers(),
      parts: [
        { partId: "0", mimeType: "text/plain", body: { data: b64url(c.mailText), size: c.mailText.length } },
        ...mail.parts.map((p) => ({ partId: p.partId, mimeType: "application/pdf", filename: p.filename,
          headers: [{ name: "Content-Type", value: `application/pdf; name="${p.filename}"` }, { name: "Content-Disposition", value: `attachment; filename="${p.filename}"` },
            { name: "Content-Transfer-Encoding", value: "base64" }, { name: "X-Attachment-Id", value: p.contentId ?? `f_${p.attachmentId}` }],
          body: { attachmentId: p.attachmentId, ...(p.size === null ? {} : { size: p.size ?? p.text.length }) } })),
      ],
    },
  });
  const calendarItem = () => ({ id: IDS.calendar, summary: c.calendarName, accessRole: calendarRole.value, timeZone: c.calendarZone });
  const event = {
    id: IDS.event, status: "confirmed", summary: c.eventTitle, location: c.eventPlace, description: c.eventText,
    start: { dateTime: "2026-12-16T10:00:00Z" }, end: { dateTime: "2026-12-16T11:00:00Z" },
    organizer: { email: c.owner, displayName: c.organizerName },
    attendees: [{ email: c.attendeeEmail, displayName: c.attendeeName, responseStatus: "accepted" }, { email: c.owner, organizer: true }],
  };
  const files: Record<string, Record<string, unknown>> = {
    [IDS.file]: { id: IDS.file, name: c.fileName, mimeType: "text/plain", size: String(c.fileText.length), parents: [IDS.folder], version: "7",
      owners: [{ displayName: c.fileOwnerName, emailAddress: c.fileOwnerEmail, me: false }] },
    [IDS.folder]: { id: IDS.folder, name: c.folderName, mimeType: "application/vnd.google-apps.folder", parents: [IDS.upper], owners: [{ me: true }] },
    [IDS.upper]: { id: IDS.upper, name: c.upperName, mimeType: "application/vnd.google-apps.folder", parents: [IDS.root], owners: [{ me: true }] },
    [IDS.root]: { id: IDS.root, name: "My Drive", mimeType: "application/vnd.google-apps.folder", owners: [{ me: true }] },
  };
  /** A new event, a new file, and a change or a move of a file, as the REST APIs answer them. */
  const write = (method: string, url: URL, text: string): Response => {
    // A multipart body: the first part is the JSON metadata.
    const body = JSON.parse(text.startsWith("--") ? text.split("\r\n\r\n")[1]!.split("\r\n--")[0]! : text) as Record<string, unknown>;
    writes.push({ method, url, body });
    if (method === "POST" && url.pathname === `/calendar/v3/calendars/${encodeURIComponent(IDS.calendar)}/events`) return json({ status: "confirmed", ...body });
    const path = url.pathname.replace(/^\/upload/, "");
    if (method === "POST" && path === "/drive/v3/files") {
      const id = String(body.id);
      files[id] = { ...body, version: "1", owners: [{ me: true }] };
      return json(files[id]);
    }
    const id = /^\/drive\/v3\/files\/([^/]+)$/.exec(path)?.[1];
    if (method !== "PATCH" || !id || !files[id]) return json({ error: { code: 404 } }, 404);
    const removed = (url.searchParams.get("removeParents") ?? "").split(",");
    const added = (url.searchParams.get("addParents") ?? "").split(",").filter(Boolean);
    files[id] = { ...files[id], ...body, parents: [...(files[id].parents as string[]).filter((p) => !removed.includes(p)), ...added], version: String(Number(files[id].version) + 1) };
    return json(files[id]);
  };
  const route = (url: URL): Response => {
    const at = url.href;
    if (url.pathname === "/drive/v3/files/generateIds") return json({ ids: ["newfile1"] });
    const key = /appProperties has \{ key='warden_key' and value='([^']+)' \}/.exec(url.searchParams.get("q") ?? "")?.[1];
    if (url.pathname === "/drive/v3/files" && key) return json({ files: Object.values(files).filter((f) => (f.appProperties as Record<string, string> | undefined)?.warden_key === key) });
    if (at.startsWith(`${GMAIL}/labels`)) return json({ labels: [{ id: "INBOX" }] });
    const thread = /^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/.exec(url.pathname)?.[1];
    if (thread && known(thread, "t")) return json({ id: thread, messages: [meta(Number(thread.slice(1)))] });
    if (url.pathname === "/gmail/v1/users/me/threads") return json({ threads: Array.from({ length: count }, (_, i) => ({ id: `t${i + 1}` })) });
    const [, owner, attachment] = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)\/attachments\/([^/?]+)$/.exec(url.pathname) ?? [];
    if (attachment && owner && known(owner, "m")) {
      if (mail.attachmentStatus) return json({ error: { code: mail.attachmentStatus } }, mail.attachmentStatus);
      const part = mail.parts.find((p) => p.attachmentId === decodeURIComponent(attachment));
      return part && !mail.gone ? json({ size: mail.attachmentSize ?? part.text.length, data: b64url(part.text) }) : json({ error: { code: 404 } }, 404);
    }
    const message = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(url.pathname)?.[1];
    if (message && known(message, "m")) {
      if (mail.gone) return json({ error: { code: 404 } }, 404);
      const n = Number(message.slice(1));
      return json(url.searchParams.get("format") === "metadata" ? meta(n) : full(n));
    }
    if (at.startsWith(`${CALENDAR}/users/me/calendarList`)) return json({ items: [calendarItem()] });
    if (at.startsWith(`${CALENDAR}/calendars/${encodeURIComponent(IDS.calendar)}/events/${IDS.event}`)) return json(event);
    if (at.startsWith(`${CALENDAR}/calendars/${encodeURIComponent(IDS.calendar)}/events`)) return json({ items: [event] });
    if (url.pathname === "/drive/v3/files" && (url.searchParams.get("q") ?? "").includes(`'${IDS.folder}' in parents`)) return json({ files: [files[IDS.file]] });
    const file = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)?.[1];
    if (file && url.searchParams.get("alt") === "media" && file === IDS.file) return new Response(c.fileText, { status: 200 });
    if (file && files[file]) return json(files[file]);
    if (file) return json({ error: { code: 404 } }, 404);
    return json({ error: { code: 404, message: "not in the fake" } }, 404);
  };
  const missing = Symbol("missing");
  const address = (text: string) => /<([^>]+)>/.exec(text)?.[1] ?? text;
  const names = (texts: string[]) => texts.flatMap((t) => { const m = /^(.+) <([^>]+)>$/.exec(t); return m ? [{ displayName: m[1], emailAddress: m[2] }] : []; });
  const mcpMail = (n: number, full: boolean) => ({
    id: mail.otherId ? "m-other" : `m${n}`, threadId: `t${n}`, labelIds: ["INBOX"], sender: address(mail.from), toRecipients: mail.to.map(address), ccRecipients: mail.cc.map(address),
    addressDisplayNames: names([mail.from, ...mail.to, ...mail.cc]), date: new Date(Number(mail.internalDate ?? 1797242400000)).toISOString(),
    ...(full ? { subject: c.subject, plaintextBody: c.mailText, attachmentIds: mail.parts.map((p) => p.attachmentId),
      attachments: mail.parts.map((p) => ({ id: p.attachmentId, filename: p.filename, mimeType: "application/pdf", ...(p.partId ? { partId: p.partId } : {}) })) } : {}),
  });
  type RestFile = { id: string; name?: string; mimeType?: string; size?: string; parents?: string[]; version?: string; trashed?: boolean; driveId?: string; ownedByMe?: boolean;
    owners?: Array<{ displayName?: string; emailAddress?: string; me?: boolean }> };
  const mcpFile = (raw: Record<string, unknown>) => {
    const f = raw as unknown as RestFile;
    const person = f.owners?.[0];
    return { id: f.id, title: f.name, mimeType: f.mimeType, fileSize: f.size, parentId: f.parents?.[0], trashed: f.trashed, sharedDriveId: f.driveId, etag: f.version,
      owner: f.ownedByMe || person?.me ? c.owner : person?.emailAddress, ownerName: person?.displayName };
  };
  const mcpEvent = () => ({ ...event, attendees: event.attendees.map((a) => ({ ...a })) });
  const toolResult = (name: string, args: Record<string, unknown>): unknown => {
    const text = (key: string) => String(args[key] ?? "");
    const nth = (id: string, prefix: string) => known(id, prefix) && !mail.gone ? Number(id.slice(1)) : null;
    switch (name) {
      case "list_labels": return { labels: [{ labelId: "INBOX", name: "INBOX", labelType: "SYSTEM" }] };
      case "search_threads": {
        if (text("query").includes("in:spam")) return {};
        const start = Number(args.pageToken ?? 0); const end = Math.min(count, start + Number(args.pageSize ?? 20));
        return { threads: Array.from({ length: end - start }, (_, i) => ({ id: `t${start + i + 1}`, messages: [mcpMail(start + i + 1, false)] })), ...(end < count ? { nextPageToken: String(end) } : {}) };
      }
      case "list_drafts": return {};
      case "get_draft": return missing;
      case "get_thread": { const n = nth(text("threadId"), "t"); return n ? { id: `t${n}`, messages: [mcpMail(n, false)] } : missing; }
      case "get_message": { const n = nth(text("messageId"), "m"); return n ? mcpMail(n, args.messageFormat === "FULL_CONTENT") : missing; }
      case "list_calendars": return { calendars: [{ id: IDS.calendar, summary: c.calendarName, timeZone: c.calendarZone }] };
      case "list_events": return args.calendarId === IDS.calendar ? { accessRole: "owner", events: [mcpEvent()] } : missing;
      case "get_event": return args.calendarId === IDS.calendar && args.eventId === IDS.event ? mcpEvent() : missing;
      case "search_files": return text("query").includes(`parentId = '${IDS.folder}'`) ? { files: [mcpFile(files[IDS.file]!)] } : {};
      case "get_file_metadata": { const f = files[text("fileId") === "root" ? IDS.root : text("fileId")]; return f ? mcpFile(f) : missing; }
      case "download_file_content": return args.fileId === IDS.file ? { id: IDS.file, title: c.fileName, mimeType: "text/plain", content: Buffer.from(c.fileText).toString("base64") } : missing;
      default: return missing;
    }
  };
  /** A stateless MCP server, as Google's: one JSON answer for each POST, no session ID and no event stream. */
  const mcp = async (server: string, init: RequestInit | undefined): Promise<Response> => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const auth = new Headers(init.headers).get("authorization") ?? "";
    if (!auth.startsWith("Bearer at-fictional")) return json({ error: { code: 401 } }, 401);
    const m = JSON.parse(String(init.body)) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string } };
    const reply = (result: unknown) => json({ jsonrpc: "2.0", id: m.id, result });
    if (m.id === undefined) return new Response(null, { status: 202 });
    if (m.method === "initialize") return reply({ protocolVersion: m.params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    const name = m.method === "tools/list" ? "tools/list" : m.params!.name!;
    const args = m.params?.arguments ?? {};
    const url = new URL(`${server}/${name}`);
    for (const [key, value] of Object.entries(args)) url.searchParams.set(key, String(value));
    calls.push(url.href);
    await during.hook?.(url);
    if (name === "tools/list") return reply({ tools: MCP_TOOLS[server]!.map((n) => ({ name: n, inputSchema: { type: "object" } })) });
    const custom = tool.answer?.(name, args);
    if (custom) return reply(custom);
    const found = toolResult(name, args);
    if (found === missing) return reply({ isError: true, content: [{ type: "text", text: "Resource not found." }], structuredContent: { error: { code: 404, status: "NOT_FOUND" } } });
    return reply({ content: [{ type: "text", text: JSON.stringify(found) }], structuredContent: found });
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (init?.signal?.aborted) throw new DOMException("The read was stopped.", "AbortError");
    if (MCP_TOOLS[url.href]) return mcp(url.href, init);
    calls.push(url.href);
    if (!GOOGLE_HOSTS.has(url.hostname)) throw new Error(`The fake Google refuses ${url.hostname}.`);
    if (init?.signal?.aborted) throw new DOMException("The read was stopped.", "AbortError");
    await during.hook?.(url);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (!auth.startsWith("Bearer at-fictional")) return json({ error: { code: 401 } }, 401);
    const method = init?.method ?? "GET";
    return method === "GET" ? route(url) : write(method, url, Buffer.from(init!.body as Uint8Array | string).toString("utf8"));
  };
  return { fetch: fetchImpl, calls, writes, calendarRole, c, mail, during, tool, files };
}
