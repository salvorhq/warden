/** HAR-136: the Calendar and Drive MCP clients against an MCP server (test/helpers/fake-mcp.ts). Fictional data only. */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { CalendarMcpApi } from "../src/calendar/mcp-api.js";
import { CalendarScopeError } from "../src/calendar/api.js";
import { Ancestry, AncestryError } from "../src/drive/ancestry.js";
import { DriveScopeError } from "../src/drive/api.js";
import { DriveMcpApi } from "../src/drive/mcp-api.js";
import { DriveQueryError } from "../src/drive/mcp-query.js";
import { UnsupportedWriteError, type GoogleMcpOptions } from "../src/google/mcp-read.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { UpstreamElicitationError } from "../src/upstream/mcp.js";
import { startFakeMcp } from "./helpers/fake-mcp.js";

type Args = Record<string, unknown>;
type Tools = Record<string, (args: Args) => unknown>;
const NOT_FOUND = { isError: true, content: [{ type: "text", text: "gone" }], structuredContent: { error: { code: 404, status: "NOT_FOUND" } } };
const raw = Symbol("raw");
const asIs = (result: unknown) => ({ [raw]: result });

const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of open.splice(0)) await close(); });

async function start(tools: Tools, o: Partial<GoogleMcpOptions> & { token?: (t: string) => boolean } = {}) {
  const calls: Array<{ tool: string; args: Args }> = [];
  const fake = await startFakeMcp((server) => {
    for (const [name, run] of Object.entries(tools)) {
      server.registerTool(name, { inputSchema: z.looseObject({}) }, (async (args: Args) => {
        calls.push({ tool: name, args });
        const out = run(args) as Record<PropertyKey, unknown>;
        return raw in out ? out[raw] : { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
      }) as never);
    }
  }, { token: o.token });
  open.push(fake.close);
  let requests = 0;
  const { token: _token, ...rest } = o;
  const options: GoogleMcpOptions = { url: fake.url, account: "work", address: "owner@example.com", bearer: async () => "tok", refresh: async () => {},
    fetchImpl: async (url, init) => { requests++; return fetch(url, init); }, ...rest };
  return { calls, options, requests: () => requests, calendar: new CalendarMcpApi(options), drive: new DriveMcpApi(options) };
}
const http = (status: number, body = "", headers: Record<string, string> = {}): Partial<GoogleMcpOptions> => ({ fetchImpl: async () => new Response(body, { status, headers }) });

describe("CalendarMcpApi", () => {
  const RANGE = { timeMin: "2026-12-15T00:00:00.000Z", timeMax: "2026-12-20T00:00:00.000Z" };

  it("calendars: reads each page and marks the primary calendar by the address of the account", async () => {
    const s = await start({ list_calendars: ({ pageToken }) => pageToken ? { calendars: [{ id: "team@group.calendar.google.com", summary: "Team" }] }
      : { calendars: [{ id: "Owner@example.com", summary: "Me", timeZone: "Europe/Zurich", description: "x" }], nextPageToken: "p2" } });
    expect(await s.calendar.calendars()).toEqual([{ id: "Owner@example.com", summary: "Me", timeZone: "Europe/Zurich", primary: true }, { id: "team@group.calendar.google.com", summary: "Team" }]);
    expect(s.calls.map((c) => c.args)).toEqual([{ pageSize: 250 }, { pageSize: 250, pageToken: "p2" }]);
    expect(await (await start({ list_calendars: () => ({}) })).calendar.calendars()).toEqual([]);
  });

  it("events: sends the range, the search text and every event type, and maps the fields", async () => {
    const s = await start({ list_events: () => ({ accessRole: "owner", events: [
      { id: "e1", status: "confirmed", summary: "Review", start: { dateTime: "2026-12-16T10:00:00Z" }, end: { dateTime: "2026-12-16T11:00:00Z" }, recurringEventId: "series",
        attendees: [{ email: "a@example.com", optionalAttendee: true, responseStatus: "accepted" }], conferenceData: { videoEntryPoint: { uri: "https://meet.example/a" } },
        attachments: [{ title: "Notes", fileUrl: "https://drive.google.com/x" }] },
      { id: "e2", start: { date: "2026-12-17" }, end: { date: "2026-12-18" }, recurrence: ["RRULE:FREQ=DAILY"], conferenceUrl: "https://meet.example/b" },
      { id: "e3", status: "cancelled" }] }) });
    const r = await s.calendar.events("team", { ...RANGE, query: "review", limit: 50 });
    expect(s.calls[0]!.args).toEqual({ calendarId: "team", startTime: RANGE.timeMin, endTime: RANGE.timeMax, orderBy: "startTime", pageSize: 50, fullText: "review",
      eventType: ["DEFAULT", "OUT_OF_OFFICE", "FOCUS_TIME", "WORKING_LOCATION", "BIRTHDAY", "FROM_GMAIL"] });
    expect(r.more).toBe(false);
    expect(r.events).toEqual([
      { id: "e1", status: "confirmed", summary: "Review", start: { dateTime: "2026-12-16T10:00:00Z" }, end: { dateTime: "2026-12-16T11:00:00Z" }, recurringEventId: "series",
        attendees: [{ email: "a@example.com", optional: true, responseStatus: "accepted" }], hangoutLink: "https://meet.example/a", attachments: [{ title: "Notes", fileUrl: "https://drive.google.com/x" }] },
      // A series that comes as one event is a recurring event too.
      { id: "e2", start: { date: "2026-12-17" }, end: { date: "2026-12-18" }, recurrence: ["RRULE:FREQ=DAILY"], recurringEventId: "e2", hangoutLink: "https://meet.example/b" }]);
  });

  it("events: pages up to the limit and says when more exist", async () => {
    const s = await start({ list_events: ({ pageToken, pageSize }) => { const at = Number(pageToken ?? 0); return { events: Array.from({ length: Math.min(2, Number(pageSize)) }, (_, i) => ({ id: `e${at + i}` })), nextPageToken: String(at + 2) }; } });
    const r = await s.calendar.events("team", { ...RANGE, query: null, limit: 3 });
    expect([r.events.map((e) => e.id), r.more]).toEqual([["e0", "e1", "e2"], true]);
    expect(s.calls.map((c) => [c.args.pageSize, c.args.pageToken, "fullText" in c.args])).toEqual([[3, undefined, false], [1, "2", false]]);
  });

  it("event: one event, null for a typed not found, and an error for another ID", async () => {
    const s = await start({ get_event: ({ eventId }) => eventId === "e1" ? { id: "e1", summary: "Review" } : eventId === "other" ? { id: "e1" }
      : eventId === "named" ? asIs({ ...NOT_FOUND, structuredContent: { error: { ...NOT_FOUND.structuredContent.error, details: [{ "@type": "type.googleapis.com/google.rpc.ResourceInfo", resourceType: "event", resourceName: "events/unrelated" }] } } }) : asIs(NOT_FOUND) });
    expect(await s.calendar.event("team", "e1")).toEqual({ id: "e1", summary: "Review" });
    expect(s.calls[0]!.args).toEqual({ calendarId: "team", eventId: "e1" });
    expect(await s.calendar.event("team", "gone")).toBeNull();
    await expect(s.calendar.event("team", "other")).rejects.toThrow("another event");
    // A "not found" about another resource is not an answer about this event.
    await expect(s.calendar.event("team", "named")).rejects.toBeInstanceOf(SourceUnavailableError);
  });

  it("an answer that does not fit the schema fails closed", async () => {
    for (const events of [[{ summary: "no id" }], [{ id: "e1", start: {} }], [{ id: "e1", start: { date: "2026-12-16", dateTime: "2026-12-16T10:00:00Z" } }], "text"]) {
      const s = await start({ list_events: () => ({ events }) });
      await expect(s.calendar.events("team", { ...RANGE, query: null, limit: 5 })).rejects.toThrow("invalid response");
    }
  });

  it("insert sends nothing", async () => {
    const s = await start({});
    await expect(s.calendar.insert("team", {} as never)).rejects.toBeInstanceOf(UnsupportedWriteError);
    expect(s.requests()).toBe(0);
  });
});

describe("DriveMcpApi", () => {
  const FILE = { id: "f1", title: "Plan", mimeType: "text/plain", fileSize: "4", parentId: "d1", owner: "Owner@example.com", ownerName: "Owner Example", etag: "v1", trashed: false,
    viewUrl: "https://drive.google.com/f1", modifiedTime: "2026-12-01T00:00:00Z", capabilities: { canEdit: true }, contentSnippet: "SECRET" };
  /** f1 -> d1 -> d2 -> ... with the given parents. */
  const tree = (parents: Record<string, string | undefined>, extra: Args = {}): Tools => ({ get_file_metadata: ({ fileId }) => {
    const id = String(fileId);
    return id in parents ? { id, title: id, mimeType: "application/vnd.google-apps.folder", owner: "owner@example.com", etag: "v1", ...(parents[id] ? { parentId: parents[id] } : {}), ...extra } : asIs(NOT_FOUND);
  } });

  it("get: maps the fields and never asks for a content snippet", async () => {
    const s = await start({ get_file_metadata: ({ fileId }) => fileId === "f1" ? FILE : fileId === "root" ? { id: "real-root", title: "My Drive" } : fileId === "other" ? FILE : asIs(NOT_FOUND) });
    const file = await s.drive.get("f1");
    expect(file).toMatchObject({ id: "f1", name: "Plan", size: "4", parents: ["d1"], version: "v1", webViewLink: "https://drive.google.com/f1",
      owners: [{ emailAddress: "Owner@example.com", displayName: "Owner Example", me: true }], capabilities: { canEdit: true } });
    expect(JSON.stringify(file)).not.toContain("SECRET");
    expect(s.calls[0]!.args).toEqual({ fileId: "f1", excludeContentSnippets: true, includeRichMetadata: true });
    expect((await s.drive.get("root"))!.id).toBe("real-root");
    expect(await s.drive.get("gone")).toBeNull();
    await expect(s.drive.get("other")).rejects.toThrow("another file");
  });

  it("parents: a folder of someone else, or of nobody, counts as shared; a shared drive does not", async () => {
    const shared = async (extra: Args) => (await (await start(tree({ d1: "d2" }, extra))).drive.parents("d1"));
    expect(await shared({})).toEqual({ parents: ["d2"], shared: false });
    expect(await shared({ owner: "else@example.com" })).toEqual({ parents: ["d2"], shared: true });
    expect(await shared({ owner: undefined })).toEqual({ parents: ["d2"], shared: true });
    expect(await shared({ owner: undefined, sharedDriveId: "sd" })).toEqual({ parents: ["d2"], shared: false });
  });

  it("list: translates the query, sorts by name in a page, and passes the page token", async () => {
    const s = await start({ search_files: () => ({ files: [{ id: "b", title: "b10" }, { id: "c", title: "b2" }, { id: "d", title: "z", mimeType: "application/vnd.google-apps.folder" }], nextPageToken: "p2" }) });
    const r = await s.drive.list("'d1' in parents and trashed = false", { limit: 50, pageToken: "p1", orderBy: "folder,name" });
    expect([r.files.map((f) => f.id), r.nextPageToken]).toEqual([["d", "c", "b"], "p2"]);
    expect(s.calls[0]!.args).toEqual({ query: "parentId = 'd1' and trashed = false", pageSize: 50, pageToken: "p1", excludeContentSnippets: true, includeRichMetadata: true });
    await s.drive.list("trashed = false", { limit: 500, pageToken: null, orderBy: "modifiedTime desc" });
    expect(s.calls[1]!.args).toMatchObject({ pageSize: 100, orderBy: "modifiedTime desc" });
    expect(await (await start({ search_files: () => ({}) })).drive.list("trashed = false", { limit: 5, pageToken: null })).toEqual({ files: [], nextPageToken: null });
  });

  it("list: a query or a sort order without a translation sends nothing", async () => {
    const s = await start({ search_files: () => ({}) });
    await expect(s.drive.list("'a' in labels", { limit: 5, pageToken: null })).rejects.toBeInstanceOf(DriveQueryError);
    await expect(s.drive.list("trashed = false", { limit: 5, pageToken: null, orderBy: "quotaBytesUsed" })).rejects.toBeInstanceOf(DriveQueryError);
    expect(s.requests()).toBe(0);
  });

  it("download and export: decode the bytes and keep the limit", async () => {
    const s = await start({ download_file_content: ({ fileId, exportMimeType }) => ({ id: fileId === "other" ? "f1" : fileId, title: "Plan", mimeType: "text/plain",
      content: fileId === "bad" ? "a*==" : fileId === "none" ? undefined : Buffer.from(exportMimeType ? "# Plan" : fileId === "big" ? "x".repeat(200_000) : "plan").toString("base64") }) });
    expect((await s.drive.download("f1", 100)).toString()).toBe("plan");
    expect((await s.drive.export("f1", "text/markdown", 100)).toString()).toBe("# Plan");
    expect(s.calls.map((c) => c.args)).toEqual([{ fileId: "f1" }, { fileId: "f1", exportMimeType: "text/markdown" }]);
    expect(await s.drive.download("f1", 2)).toEqual({ tooLarge: null });
    // The read of the answer itself stops at the limit.
    expect(await s.drive.download("big", 100)).toEqual({ tooLarge: null });
    for (const id of ["bad", "none", "other"]) await expect(s.drive.download(id, 100), id).rejects.toBeInstanceOf(SourceUnavailableError);
  });

  it("folder ancestry: the parentId walk ends at the root, at a cycle and at the depth limit (Gap #3b)", async () => {
    const walk = async (parents: Record<string, string | undefined>) => {
      const s = await start(tree(parents));
      return { levels: await new Ancestry((id) => s.drive.parents(id), s.drive.ancestryLimits).levels(["d1"]).catch((e: unknown) => e), reads: s.calls.length };
    };
    const line = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i + 1}`, i + 1 < n ? `d${i + 2}` : undefined]));
    expect(await walk(line(3))).toEqual({ levels: [["d1"], ["d2"], ["d3"]], reads: 3 });
    expect((await walk(line(10))).levels).toHaveLength(10);
    expect((await walk(line(11))).levels).toBeInstanceOf(AncestryError);
    expect(await walk({ d1: "d2", d2: "d3", d3: "d1" })).toEqual({ levels: [["d1"], ["d2"], ["d3"]], reads: 3 });
    // A folder that Drive does not show could hide a deny rule.
    expect((await walk({ d1: "hidden" })).levels).toBeInstanceOf(AncestryError);
  });

  it("each write sends nothing", async () => {
    const s = await start({});
    for (const work of [s.drive.generateId(), s.drive.create(), s.drive.update()]) await expect(work).rejects.toBeInstanceOf(UnsupportedWriteError);
    expect(s.requests()).toBe(0);
  });
});

describe("both clients: errors, tokens and the transport", () => {
  it("a missing scope and another refusal", async () => {
    const scope = JSON.stringify({ error: { status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } });
    for (const o of [http(403, scope), http(403, "", { "WWW-Authenticate": 'Bearer error="insufficient_scope"' })]) {
      const s = await start({}, o);
      await expect(s.calendar.calendars()).rejects.toBeInstanceOf(CalendarScopeError);
      await expect(s.drive.get("f1")).rejects.toBeInstanceOf(DriveScopeError);
    }
    for (const status of [403, 500]) {
      const s = await start({}, http(status, "SERVICE_DISABLED"));
      await expect(s.calendar.calendars()).rejects.toMatchObject({ name: "SourceUnavailableError", status });
      await expect(s.drive.get("f1")).rejects.toMatchObject({ name: "SourceUnavailableError", status });
    }
  });

  it("an approval question of Google fails closed, and its cause is typed (Gap #4)", async () => {
    const ask = () => asIs({ content: [], resultType: "input_required", requestState: "s" });
    const s = await start({ list_calendars: ask, get_file_metadata: ask });
    for (const work of [s.calendar.calendars(), s.drive.get("f1")]) {
      const e = await work.then(() => null, (x: unknown) => x as Error);
      expect(e).toBeInstanceOf(SourceUnavailableError);
      expect(e!.cause).toBeInstanceOf(UpstreamElicitationError);
    }
  });

  it("a 401 refreshes once with a new token; a display read makes no refresh", async () => {
    let token = "old"; let refreshed = 0; const seen: unknown[] = [];
    const s = await start({ list_calendars: () => ({ calendars: [] }) }, { token: (t) => t === "new", bearer: async (o) => { seen.push(o); return token; }, refresh: async () => { refreshed++; token = "new"; } });
    await expect(s.calendar.calendars({ readOnly: true })).rejects.toMatchObject({ status: 401 });
    expect([refreshed, seen]).toEqual([0, [{ readOnly: true }]]);
    expect(await s.calendar.calendars()).toEqual([]);
    // One token for each try, not one for each HTTP request.
    expect([refreshed, seen.length]).toEqual([1, 3]);
  });

  it("an error of the token port reaches the caller as it is", async () => {
    const lost = Object.assign(new Error("no token"), { name: "NeedsReconnectError" });
    const s = await start({}, { bearer: async () => { throw lost; } });
    await expect(s.calendar.calendars()).rejects.toBe(lost);
    await expect(s.drive.get("f1")).rejects.toBe(lost);
  });

  it("a signal that aborts in the wait after an HTTP 429 stops the read, and no second request goes out", async () => {
    let requests = 0; let tokens = 0;
    const limited = async (after: string) => { requests = 0; tokens = 0; return start({}, { bearer: async () => { tokens++; return "tok"; },
      fetchImpl: async () => { requests++; return new Response("", { status: 429, headers: { "Retry-After": after } }); } }); };
    const s = await limited("0.2");
    const stop = new AbortController();
    const work = s.drive.get("f1", { signal: stop.signal, readOnly: true });
    setTimeout(() => stop.abort(), 50);
    await expect(work).rejects.toBeInstanceOf(SourceUnavailableError);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect([requests, tokens]).toEqual([1, 1]);
    // Guard: without an abort the client tries one more time.
    await expect((await limited("0")).drive.get("f1", { signal: new AbortController().signal })).rejects.toMatchObject({ status: 429 });
    expect(requests).toBe(2);
  });

  it("the signal of a display read stops the token wait and the request", async () => {
    for (const o of [{ bearer: () => new Promise<string>(() => {}) }, { fetchImpl: (async () => new Promise<Response>(() => {})) as typeof fetch }]) {
      const s = await start({}, o);
      const stop = new AbortController();
      const work = s.drive.get("f1", { signal: stop.signal, readOnly: true });
      setTimeout(() => stop.abort(), 20);
      await expect(work).rejects.toThrow();
      await expect(s.calendar.calendars({ signal: stop.signal })).rejects.toThrow("stopped");
    }
  });
});
