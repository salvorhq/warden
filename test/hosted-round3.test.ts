/**
 * Hosted no-storage, review round 3 (findings 4, 6 and 20). Each test has a control that the unchanged case still works.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleCalendarApi } from "../src/calendar/api.js";
import { GoogleDriveApi } from "../src/drive/api.js";
import { FOLDER_MIME } from "../src/drive/uri.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { fakeGoogle, GMAIL, IDS, type FakeGoogle } from "./helpers/fake-google-fetch.js";
import { hostedApp as hosted, type HostedOptions } from "./helpers/hosted-app.js";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/* ---------- Finding 20: the local timeout covers the token wait, as on main ---------- */

/**
 * A fake clock for AbortSignal.timeout: the fake timers do not control the Node timeout signal, so this stub gives a
 * signal that aborts on the fake setTimeout. `created` logs each timeout, in order with the token calls.
 */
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
/** A Google answer after `ms`. It stops with the request signal, as the real fetch does. */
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

describe("Google clients: the HTTP timeout starts before the token wait, as on main (review round 3, finding 20)", () => {
  const event = { id: IDS.event, status: "confirmed" };
  const calendar = (tokenMs: number, answerMs: number, log: string[]) => new GoogleCalendarApi({ base: "https://www.googleapis.com/calendar/v3", account: "work",
    bearer: () => { log.push("token"); return later(tokenMs, "at-fictional"); }, refresh: async () => {}, fetchImpl: slowFetch(answerMs, event) });
  const drive = (tokenMs: number, answerMs: number, log: string[]) => new GoogleDriveApi({ base: "https://www.googleapis.com/drive/v3", upload: "https://www.googleapis.com/upload/drive/v3",
    account: "work", bearer: () => { log.push("token"); return later(tokenMs, "at-fictional"); }, refresh: async () => {}, fetchImpl: slowFetch(answerMs, { id: IDS.file, parents: [IDS.folder] }) });

  it("Calendar: a 10 s token and a 25 s answer fail at 30 s; a 10 s token and a 15 s answer return", async () => {
    const log: string[] = [];
    fakeClock(log);
    const slow = calendar(10_000, 25_000, log).event(IDS.calendar, IDS.event);
    expect((await settle(slow, 29_999)).done).toBe(false);
    const end = await settle(slow, 1);
    expect(end.done).toBe(true);
    expect(end.error).toBeInstanceOf(SourceUnavailableError);
    // The order of main (674cc37): the timeout first, then the token.
    expect(log).toEqual(["timeout 30000", "token"]);
    // Control: within 30 s in total.
    const ok = await settle(calendar(10_000, 15_000, []).event(IDS.calendar, IDS.event), 25_000);
    expect([ok.done, ok.error, (ok.value as { id?: string } | null)?.id]).toEqual([true, undefined, IDS.event]);
  });

  it("Drive: a 20 s token and a 45 s answer fail at 60 s; a 20 s token and a 30 s answer return", async () => {
    const log: string[] = [];
    fakeClock(log);
    const slow = drive(20_000, 45_000, log).get(IDS.file);
    expect((await settle(slow, 59_999)).done).toBe(false);
    const end = await settle(slow, 1);
    expect(end.done).toBe(true);
    expect(end.error).toBeInstanceOf(SourceUnavailableError);
    expect(log).toEqual(["timeout 60000", "token"]);
    const ok = await settle(drive(20_000, 30_000, []).get(IDS.file), 50_000);
    expect([ok.done, ok.error, (ok.value as { id?: string } | null)?.id]).toEqual([true, undefined, IDS.file]);
  });
});

