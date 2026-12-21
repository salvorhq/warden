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
export const IDS = { calendar: "team1@group.calendar.google.com", event: "evt1", file: "file1", folder: "fold1", root: "root0", message: "m1", thread: "t1", attachment: "a1", part: "1" };

export interface Canaries {
  owner: string; calendarName: string; calendarZone: string; eventTitle: string; eventPlace: string; eventText: string;
  attendeeName: string; attendeeEmail: string; organizerName: string;
  fileName: string; folderName: string; fileOwnerName: string; fileOwnerEmail: string; fileText: string;
  peer: string; peerName: string; subject: string; mailText: string; attachmentName: string; attachmentText: string;
}

export function canaries(): Canaries {
  const mail = (label: string) => `${canary(label).toLowerCase()}@example.org`;
  return {
    owner: mail("owner"), calendarName: canary("calname"), calendarZone: "America/Argentina/Ushuaia", eventTitle: canary("eventtitle"),
    eventPlace: canary("eventplace"), eventText: canary("eventtext"), attendeeName: canary("attendeename"), attendeeEmail: mail("attendee"),
    organizerName: canary("organizername"), fileName: canary("filename"), folderName: canary("foldername"), fileOwnerName: canary("fileowner"),
    fileOwnerEmail: mail("fileowneremail"), fileText: canary("filetext"), peer: mail("peer"), peerName: canary("peername"), subject: canary("subject"),
    mailText: canary("mailtext"), attachmentName: `${canary("attname")}.pdf`, attachmentText: canary("attbytes"),
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

export interface FakeGoogle {
  fetch: typeof fetch;
  /** Every URL that reached this fake, in order. */
  calls: string[];
  c: Canaries;
  /** Gmail: the message as Google gives it now. A test can change the participants between delivery and fetch. */
  mail: { from: string };
}

export function fakeGoogle(c: Canaries = canaries()): FakeGoogle {
  const calls: string[] = [];
  const mail = { from: `${c.peerName} <${c.peer}>` };
  const headers = () => [
    { name: "From", value: mail.from },
    { name: "To", value: c.owner },
    { name: "Subject", value: c.subject },
    { name: "Date", value: "Mon, 14 Dec 2026 10:00:00 +0000" },
  ];
  const meta = () => ({ id: IDS.message, threadId: IDS.thread, labelIds: ["INBOX"], internalDate: "1797242400000", payload: { headers: headers() } });
  const full = () => ({
    ...meta(),
    payload: {
      mimeType: "multipart/mixed", headers: headers(),
      parts: [
        { partId: "0", mimeType: "text/plain", body: { data: b64url(c.mailText), size: c.mailText.length } },
        { partId: IDS.part, mimeType: "application/pdf", filename: c.attachmentName, body: { attachmentId: IDS.attachment, size: c.attachmentText.length } },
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
  const files: Record<string, unknown> = {
    [IDS.file]: { id: IDS.file, name: c.fileName, mimeType: "text/plain", size: String(c.fileText.length), parents: [IDS.folder],
      owners: [{ displayName: c.fileOwnerName, emailAddress: c.fileOwnerEmail, me: false }] },
    [IDS.folder]: { id: IDS.folder, name: c.folderName, mimeType: "application/vnd.google-apps.folder", parents: [IDS.root], owners: [{ me: true }] },
    [IDS.root]: { id: IDS.root, name: "My Drive", mimeType: "application/vnd.google-apps.folder", owners: [{ me: true }] },
  };
  const route = (url: URL): Response => {
    const at = url.href;
    if (at.startsWith(`${GMAIL}/labels`)) return json({ labels: [{ id: "INBOX" }] });
    if (at.startsWith(`${GMAIL}/threads/${IDS.thread}`)) return json({ id: IDS.thread, messages: [meta()] });
    if (at.startsWith(`${GMAIL}/threads`)) return json({ threads: [{ id: IDS.thread }] });
    if (at.startsWith(`${GMAIL}/messages/${IDS.message}/attachments/${IDS.attachment}`)) return json({ size: c.attachmentText.length, data: b64url(c.attachmentText) });
    if (at.startsWith(`${GMAIL}/messages/${IDS.message}`)) return json(url.searchParams.get("format") === "metadata" ? meta() : full());
    if (at.startsWith(`${CALENDAR}/users/me/calendarList`)) return json({ items: [calendarItem] });
    if (at.startsWith(`${CALENDAR}/calendars/${encodeURIComponent(IDS.calendar)}/events/${IDS.event}`)) return json(event);
    if (at.startsWith(`${CALENDAR}/calendars/${encodeURIComponent(IDS.calendar)}/events`)) return json({ items: [event] });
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
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (!auth.startsWith("Bearer at-fictional")) return json({ error: { code: 401 } }, 401);
    return route(url);
  };
  return { fetch: fetchImpl, calls, c, mail };
}
