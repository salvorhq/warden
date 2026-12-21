/**
 * Hosted no-storage, review round 5 (findings 25 and 26, minors 27, 28 and 29). Each refusal test has a control that the
 * unchanged case still works.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { ISSUANCE_READ_FACTOR } from "../src/messages/email/flow.js";
import type { SnapshotPart } from "../src/messages/email/adapter.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { fakeGoogle, GMAIL, IDS, type FakeGoogle, type FakePart } from "./helpers/fake-google-fetch.js";
import { hostedApp as hosted } from "./helpers/hosted-app.js";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/* ---------- Finding 25: the Gmail client awaits the token before the timeout starts, as on main ---------- */

/** As in hosted-round3.test.ts: a timeout signal on the fake clock, logged in order with the token calls. */
function fakeClock(log: string[]) {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    log.push(`timeout ${ms}`);
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
    return c.signal;
  });
}
const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
const slowFetch = (ms: number, body: unknown): typeof fetch => async (_input, init) => new Promise<Response>((resolve, reject) => {
  const signal = init?.signal;
  if (signal?.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(() => resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })), ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});
async function settle<T>(work: Promise<T>, ms: number): Promise<{ done: boolean; value?: T; error?: unknown }> {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  work.then((value) => { state.done = true; state.value = value; }, (error: unknown) => { state.done = true; state.error = error; });
  await vi.advanceTimersByTimeAsync(ms);
  return state;
}

describe("Gmail client: the token first, then the 30 s HTTP timeout, as on main (review round 5, finding 25)", () => {
  const gmail = (tokenMs: number, answerMs: number, log: string[]) => new GmailApiAdapter({ base: GMAIL,
    bearer: () => { log.push("token"); return later(tokenMs, "at-fictional-work"); }, refresh: async () => {},
    fetchImpl: slowFetch(answerMs, { id: IDS.message, threadId: IDS.thread }) });

  it("a 10 s token and a 25 s answer return after 35 s; a 10 s token and a 35 s answer fail at 40 s", async () => {
    const log: string[] = [];
    fakeClock(log);
    const ok = gmail(10_000, 25_000, log).threadOf(IDS.message);
    expect((await settle(ok, 34_999)).done).toBe(false);
    const end = await settle(ok, 1);
    expect([end.done, end.error, end.value]).toEqual([true, undefined, IDS.thread]);
    // The order of main (674cc37): the token, then the timeout.
    expect(log).toEqual(["token", "timeout 30000"]);
    // Control: past the deadline after the token, the request fails.
    const late: string[] = [];
    fakeClock(late);
    const slow = gmail(10_000, 35_000, late).threadOf(IDS.message);
    expect((await settle(slow, 39_999)).done).toBe(false);
    const failed = await settle(slow, 1);
    expect(failed.done).toBe(true);
    expect(failed.error).toBeInstanceOf(SourceUnavailableError);
    expect(late).toEqual(["token", "timeout 30000"]);
  });
});

/* ---------- Minor 28: the signal also stops the token wait and the refresh wait ---------- */

describe("Gmail issuance read: the signal stops the token wait and the refresh wait (review round 5, minor 28)", () => {
  const hang = () => new Promise<never>(() => {});
  const partOf = async (google: FakeGoogle) => (await new GmailApiAdapter({ base: GMAIL, bearer: async () => "at-fictional-work", refresh: async () => {},
    fetchImpl: google.fetch }).snapshot(IDS.message))!.parts[0]!;

  it("a token that never comes ends at the abort, with no request", async () => {
    const google = fakeGoogle();
    const part = await partOf(google);
    const fetchImpl = vi.fn(google.fetch);
    const api = new GmailApiAdapter({ base: GMAIL, bearer: hang, refresh: async () => {}, fetchImpl });
    const stop = new AbortController();
    const read = api.partBytes(IDS.message, part, 1_000_000, { signal: stop.signal });
    stop.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a refresh that never ends after a 401 ends at the abort", async () => {
    const google = fakeGoogle();
    const part = await partOf(google);
    let refreshed = false;
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 401 }));
    const api = new GmailApiAdapter({ base: GMAIL, bearer: async () => "at-fictional-work", refresh: () => { refreshed = true; return hang(); }, fetchImpl });
    const stop = new AbortController();
    const read = api.partBytes(IDS.message, part, 1_000_000, { signal: stop.signal });
    await vi.waitFor(() => expect(refreshed).toBe(true));
    stop.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Control: a refresh that ends gives the retry and the bytes.
    const answers = [new Response("{}", { status: 401 })];
    const retried = new GmailApiAdapter({ base: GMAIL, bearer: async () => "at-fictional-work", refresh: async () => {},
      fetchImpl: async (input, init) => answers.shift() ?? google.fetch(input, init) });
    expect(await retried.partBytes(IDS.message, part, 1_000_000, { signal: new AbortController().signal })).toMatchObject({ size: google.c.attachmentText.length });
  });
});

/* ---------- Finding 26: the attachment read is bounded before JSON parsing ---------- */

/**
 * An attachment answer of `total` bytes as a stream of `chunk` bytes. `pulled` counts the bytes that the reader took,
 * `cancelled` tells that the reader stopped the stream. `length`: a Content-Length header.
 */
function streamed(total: number, chunk = 1024, length?: number) {
  const state = { pulled: 0, cancelled: false };
  const text = `{"size":${Math.floor((total - 30) * 3 / 4)},"data":"${"A".repeat(total - 30)}"}`.padEnd(total, " ");
  const bytes = Buffer.from(text, "utf8");
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= bytes.length) { controller.close(); return; }
      const next = bytes.subarray(state.pulled, state.pulled + chunk);
      state.pulled += next.length;
      controller.enqueue(new Uint8Array(next));
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (length !== undefined) headers["content-length"] = String(length);
  return { state, response: new Response(body, { status: 200, headers }) };
}
const filePart = (size: number | null): SnapshotPart => ({ name: "fictional.pdf", type: "application/pdf", size, part: IDS.part, revision: "r".repeat(64), attachmentId: IDS.attachment });
const apiWith = (response: () => Response) => new GmailApiAdapter({ base: GMAIL, bearer: async () => "at-fictional-work", refresh: async () => {}, fetchImpl: async () => response() });
/** The answer limit for a cap of `max` bytes: the base64 length plus the 4096 bytes of JSON envelope. */
const limitOf = (max: number) => Math.ceil(max / 3) * 4 + 4096;

describe("Gmail attachment read: bounded before JSON parsing (review round 5, finding 26)", () => {
  const MAX = 1000;
  const TOTAL = 1_048_576;

  it("no size field and a 1 MiB answer: the reader stops at the limit and cancels the answer", async () => {
    const s = streamed(TOTAL);
    const json = vi.spyOn(Response.prototype, "json");
    expect(await apiWith(() => s.response).partBytes(IDS.message, filePart(null), MAX)).toEqual({ tooLarge: MAX + 1 });
    expect(s.state.cancelled).toBe(true);
    expect(s.state.pulled).toBeGreaterThan(limitOf(MAX));
    expect(s.state.pulled).toBeLessThanOrEqual(limitOf(MAX) + 1024);
    expect(s.state.pulled).toBeLessThan(TOTAL / 100);
    expect(json).not.toHaveBeenCalled();
  });

  it("an understated size field reads no more than the limit either", async () => {
    const s = streamed(TOTAL);
    expect(await apiWith(() => s.response).partBytes(IDS.message, filePart(10), MAX, { signal: new AbortController().signal })).toEqual({ tooLarge: MAX + 1 });
    expect(s.state.cancelled).toBe(true);
    expect(s.state.pulled).toBeLessThanOrEqual(limitOf(MAX) + 1024);
  });

  it("a Content-Length over the limit is refused before any chunk is read", async () => {
    const s = streamed(TOTAL, 1024, TOTAL);
    expect(await apiWith(() => s.response).partBytes(IDS.message, filePart(null), MAX)).toEqual({ tooLarge: MAX + 1 });
    expect(s.state.pulled).toBe(0);
    expect(s.state.cancelled).toBe(true);
  });

  it("a data value over the cap inside the limit is refused before it is decoded", async () => {
    const data = Buffer.alloc(MAX + 600, 7).toString("base64url");
    expect(data.length).toBeLessThan(limitOf(MAX));
    const from = vi.spyOn(Buffer, "from");
    expect(await apiWith(() => new Response(JSON.stringify({ data }))).partBytes(IDS.message, filePart(null), MAX)).toEqual({ tooLarge: MAX + 1 });
    expect(from.mock.calls.filter((c) => c[0] === data)).toEqual([]);
  });

  it("control: an answer at the cap, as a stream with no size field, gives the bytes", async () => {
    const data = Buffer.alloc(MAX, 7);
    const body = JSON.stringify({ size: MAX, data: data.toString("base64url") });
    const chunks = [...Buffer.from(body)].reduce<number[][]>((out, b, i) => { if (i % 100 === 0) out.push([]); out[out.length - 1]!.push(b); return out; }, []);
    const response = () => new Response(new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(new Uint8Array(x)); c.close(); } }));
    const got = await apiWith(response).partBytes(IDS.message, filePart(null), MAX);
    expect(got).toMatchObject({ size: MAX, type: "application/pdf" });
    expect((got as { data: Buffer }).data.equals(data)).toBe(true);
  });
});

/* ---------- Finding 26: the total read budget of one hosted call ---------- */

type Delivered = { status: string; chats: Array<{ messages: Array<{ attachments?: Array<{ id?: string; name: string }> }> }>; pending: { request_id: string } | null };
const handlesOf = (a: Delivered) => a.chats.flatMap((c) => c.messages.flatMap((m) => (m.attachments ?? []).map((x) => x.id).filter((id): id is string => !!id)));
const listedOf = (a: Delivered) => a.chats.flatMap((c) => c.messages.flatMap((m) => m.attachments ?? []));
const attachmentCalls = (h: { google: FakeGoogle }, from = 0) => h.google.calls.slice(from).filter((u) => u.includes("/attachments/"));
const search = (h: ReturnType<typeof hosted>) => h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never) as Promise<Delivered>;
async function approvedSearch(h: ReturnType<typeof hosted>): Promise<Delivered> {
  const asked = await search(h);
  expect(asked.pending?.request_id).toMatch(/^req_/);
  h.app.owner.decide(asked.pending!.request_id, "allow_once");
  const answer = await h.app.lifecycle.resume(h.ctx(), asked.pending!.request_id) as Delivered;
  expect(answer.status).toBe("ok");
  return answer;
}

/*
 * A cap of 300 bytes gives a budget of 1200 answer bytes. Each attachment is 240 bytes: an answer of 342 bytes
 * ({"size":240,"data":"<320 characters>"}), so three reads take 1026 bytes and the fourth does not fit.
 */
const CAP = 300;
const capped = (c: { attachments: { max_bytes: number } }) => { c.attachments.max_bytes = CAP; };
const ANSWER = `{"size":240,"data":"${Buffer.alloc(240).toString("base64url")}"}`.length;
const parts = (google: FakeGoogle, n: number, size?: null): FakePart[] => Array.from({ length: n }, (_, i) => ({ partId: String(i + 1),
  filename: `fictional-${i + 1}.pdf`, attachmentId: `a${i + 1}`, text: String.fromCharCode(97 + i).repeat(240), ...(size === null ? { size: null } : {}) }));

describe("hosted issuance: the total read budget of one call (review round 5, finding 26)", () => {
  it("the fixture: 4 times the cap, three answers fit and four do not", () => {
    expect(ISSUANCE_READ_FACTOR).toBe(4);
    expect(ANSWER).toBe(342);
    expect(3 * ANSWER).toBeLessThanOrEqual(ISSUANCE_READ_FACTOR * CAP);
    expect(4 * ANSWER).toBeGreaterThan(ISSUANCE_READ_FACTOR * CAP);
  });

  it("five attachments with a size field in one message: three handles, then no read and no handle", async () => {
    const google = fakeGoogle();
    google.mail.parts = parts(google, 5);
    const h = hosted({ google, config: capped as never });
    const answer = await approvedSearch(h);
    expect(listedOf(answer)).toHaveLength(5);
    expect(handlesOf(answer)).toHaveLength(3);
    expect(listedOf(answer).slice(3).map((a) => a.id)).toEqual([undefined, undefined]);
    // A declared size over the bytes left is not read.
    expect(attachmentCalls(h)).toHaveLength(3);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get()).toEqual({ n: 3 });
  });

  it("five attachments with no size field: the fourth read stops at the budget, the fifth is not read", async () => {
    const google = fakeGoogle();
    google.mail.parts = parts(google, 5, null);
    const h = hosted({ google, config: capped as never });
    const answer = await approvedSearch(h);
    expect(listedOf(answer)).toHaveLength(5);
    expect(handlesOf(answer)).toHaveLength(3);
    expect(attachmentCalls(h)).toHaveLength(4);
  });

  it("several messages in one call share one budget; the next call has its own", async () => {
    const google = fakeGoogle(undefined, { messages: 3 });
    google.mail.parts = parts(google, 2, null);
    const h = hosted({ google, config: capped as never });
    const answer = await approvedSearch(h);
    // Guard: three messages with two attachments each were delivered.
    expect(answer.chats.flatMap((c) => c.messages)).toHaveLength(3);
    expect(listedOf(answer)).toHaveLength(6);
    expect(handlesOf(answer)).toHaveLength(3);
    expect(attachmentCalls(h)).toHaveLength(4);
    expect(new Set(attachmentCalls(h).map((u) => /messages\/([^/]+)\//.exec(u)![1])).size).toBe(2);
    // The budget is of the call, not of the context: a new call reads and issues again.
    const mark = h.google.calls.length;
    expect(handlesOf(await approvedSearch(h))).toHaveLength(3);
    expect(attachmentCalls(h, mark)).toHaveLength(4);
  });

  it("control: three attachments within the budget all get handles that fetch", async () => {
    const google = fakeGoogle();
    google.mail.parts = parts(google, 3, null);
    const h = hosted({ google, config: capped as never });
    const handles = handlesOf(await approvedSearch(h));
    expect(handles).toHaveLength(3);
    for (const [i, id] of handles.entries()) {
      const got = await h.app.attachments.get(h.ctx(), id);
      expect(got.status).toBe("ok");
      expect((got as { data: Buffer }).data.toString("utf8")).toBe(String.fromCharCode(97 + i).repeat(240));
    }
  });

  it("an oversized answer with no size field at issuance gives no handle; control: a small one does", async () => {
    const google = fakeGoogle();
    google.mail.parts = [{ ...google.mail.parts[0]!, size: null, text: "x".repeat(100_000) }];
    const h = hosted({ google, config: capped as never });
    const answer = await approvedSearch(h);
    expect(listedOf(answer)).toHaveLength(1);
    expect(handlesOf(answer)).toEqual([]);
    expect(attachmentCalls(h)).toHaveLength(1);
    const small = fakeGoogle();
    small.mail.parts = [{ ...small.mail.parts[0]!, size: null, text: "x".repeat(200) }];
    expect(handlesOf(await approvedSearch(hosted({ google: small, config: capped as never })))).toHaveLength(1);
  });
});

/* ---------- Minor 27: bytes that grew over the cap at the fetch give not_available ---------- */

describe("hosted fetch: bytes over the cap cannot be checked, so not_available (review round 5, minor 27)", () => {
  it("a part with no size field that grew over the cap gives not_available with no size; control: unchanged gives ok", async () => {
    const google = fakeGoogle();
    google.mail.parts = [{ ...google.mail.parts[0]!, size: null, text: "x".repeat(200) }];
    const h = hosted({ google, config: capped as never });
    const [handle] = handlesOf(await approvedSearch(h));
    expect(handle).toMatch(/^att_/);
    expect((await h.app.attachments.get(h.ctx(), handle!)).status).toBe("ok");
    h.google.mail.parts = [{ ...h.google.mail.parts[0]!, text: "x".repeat(CAP + 50) }];
    const answer = await h.app.attachments.get(h.ctx(), handle!);
    expect(answer).toEqual({ status: "not_available" });
    expect(JSON.stringify(answer)).not.toContain(String(CAP + 50));
  });
});

/* ---------- Minor 29: no download when a revision is absent in the part list ---------- */

describe("hosted issuance: the complete revision list comes before the first download (review round 5, minor 29)", () => {
  it("one of two parts with no part ID (no revision): no download and no handle; control: both with part IDs", async () => {
    const google = fakeGoogle(undefined, { duplicate: true });
    google.mail.parts = [google.mail.parts[0]!, { ...google.mail.parts[1]!, partId: undefined }];
    const h = hosted({ google });
    const answer = await approvedSearch(h);
    expect(listedOf(answer)).toHaveLength(2);
    expect(handlesOf(answer)).toEqual([]);
    expect(attachmentCalls(h)).toEqual([]);
    const both = hosted({ google: fakeGoogle(undefined, { duplicate: true }) });
    expect(handlesOf(await approvedSearch(both))).toHaveLength(2);
    expect(attachmentCalls(both)).toHaveLength(2);
  });
});
