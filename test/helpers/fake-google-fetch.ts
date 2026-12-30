/**
 * A fake Google for the hosted no-storage tests (review B1, B2, M11). It is a fetch function: the tests pass it as
 * AppOptions.googleFetch, so every Google request of the real connectors goes through it. Each upstream field holds a
 * canary string, so a test can look for it in every table of the database.
 */
import { randomBytes } from "node:crypto";

export const canary = (label: string) => `CANARY${label}${randomBytes(4).toString("hex")}`;

export const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
export const CALENDAR = "https://www.googleapis.com/calendar/v3";
export const DRIVE = "https://www.googleapis.com/drive/v3";
export const GOOGLE_HOSTS = new Set(["gmail.googleapis.com", "www.googleapis.com"]);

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
  labelIds?: string[];
  /** The Bcc header, as a draft can have it. */
  bcc?: string;
  /** The list of drafts has the message, also without its label. */
  listedDraft?: boolean;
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
  /** Every URL that reached this fake, in order. */
  calls: string[];
  c: Canaries;
  /** Gmail: the message as Google gives it now. A test can change it between delivery and fetch. */
  mail: FakeMail;
  /** Runs before each answer, with the URL: a test changes a rule or the account during a provider read. */
  during: { hook?: (url: URL) => void | Promise<void> };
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
  const during: FakeGoogle["during"] = {};
  const headers = () => [
    ...(mail.bcc === undefined ? [] : [{ name: "Bcc", value: mail.bcc }]),
    { name: "From", value: mail.from },
    { name: "To", value: mail.to.join(", ") },
    ...(mail.cc.length ? [{ name: "Cc", value: mail.cc.join(", ") }] : []),
    { name: "Subject", value: c.subject },
    { name: "Date", value: "Mon, 14 Dec 2026 10:00:00 +0000" },
  ];
  const meta = (n = 1) => ({ id: mail.otherId ? "m-other" : `m${n}`, threadId: `t${n}`, labelIds: mail.labelIds ?? ["INBOX"], ...(mail.internalDate === null ? {} : { internalDate: mail.internalDate }), payload: { headers: headers() } });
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
  const calendarItem = { id: IDS.calendar, summary: c.calendarName, accessRole: "owner", timeZone: c.calendarZone };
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
  const route = (url: URL): Response => {
    const at = url.href;
    if (at.startsWith(`${GMAIL}/labels`)) return json({ labels: [{ id: "INBOX" }] });
    if (url.pathname === "/gmail/v1/users/me/drafts") return json({ drafts: mail.labelIds?.includes("DRAFT") || mail.listedDraft ? [{ message: { id: "m1", threadId: "t1" } }] : [] });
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
    if (at.startsWith(`${CALENDAR}/users/me/calendarList`)) return json({ items: [calendarItem] });
    if (at.startsWith(`${CALENDAR}/calendars/${encodeURIComponent(IDS.calendar)}/events/${IDS.event}`)) return json(event);
    if (at.startsWith(`${CALENDAR}/calendars/${encodeURIComponent(IDS.calendar)}/events`)) return json({ items: [event] });
    if (url.pathname === "/drive/v3/files" && (url.searchParams.get("q") ?? "").includes(`'${IDS.folder}' in parents`)) return json({ files: [files[IDS.file]] });
    const file = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)?.[1];
    if (file && url.searchParams.get("alt") === "media" && file === IDS.file) return new Response(c.fileText, { status: 200 });
    if (file && files[file]) return json(files[file]);
    if (file) return json({ error: { code: 404 } }, 404);
    return json({ error: { code: 404, message: "not in the fake" } }, 404);
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.href);
    if (!GOOGLE_HOSTS.has(url.hostname)) throw new Error(`The fake Google refuses ${url.hostname}.`);
    if (init?.signal?.aborted) throw new DOMException("The read was stopped.", "AbortError");
    await during.hook?.(url);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (!auth.startsWith("Bearer at-fictional")) return json({ error: { code: 401 } }, 401);
    return route(url);
  };
  return { fetch: fetchImpl, calls, c, mail, during, files };
}
