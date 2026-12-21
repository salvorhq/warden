/**
 * Hosted no-storage, review round 5 (finding 25, minor 28). Each refusal test has a control that the
 * unchanged case still works.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { fakeGoogle, GMAIL, IDS, type FakeGoogle } from "./helpers/fake-google-fetch.js";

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
