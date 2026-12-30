/**
 * Hosted no-storage, review round 3 (findings 4, 6 and 20). Each test has a control that the unchanged case still works.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleCalendarApi } from "../src/calendar/api.js";
import { GoogleDriveApi } from "../src/drive/api.js";
import { FOLDER_MIME } from "../src/drive/uri.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { fakeGoogle, GMAIL, IDS, isTool, type FakeGoogle } from "./helpers/fake-google-fetch.js";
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

/* ---------- Finding 6: each list result is read again before delivery ---------- */

describe("hosted Drive list: the direct parents of each result are read again after the list (review round 3, finding 6)", () => {
  const denied = "den1";
  type Listed = { status: string; files: Array<{ id?: string; uri?: string }>; pending: { request_id: string } | null };
  const setUp = (h: ReturnType<typeof hosted>) => {
    h.google.files[denied] = { id: denied, name: "Denied", mimeType: FOLDER_MIME, parents: [IDS.root], owners: [{ me: true }] };
    h.app.rules.setOwnerRule("*", `gdrive:folder:${denied}`, "deny");
  };
  /** After the list answer, the next Drive request sees `change` applied: the file changes once the list is out. */
  const afterList = (google: FakeGoogle, change: () => void) => {
    let listed = false; let done = false;
    google.during.hook = (url) => {
      if (isTool(url.href, "search_files")) { listed = true; return; }
      if (listed && !done) { done = true; change(); }
    };
  };
  const filesOf = (r: Listed) => JSON.stringify(r.files);
  /** A rule delivery needs folders that the owner owns: a shared folder turns an allow into an ask. */
  const owned = (google: FakeGoogle) => { for (const f of Object.values(google.files)) f.ownedByMe = true; };
  async function approvedList(h: ReturnType<typeof hosted>): Promise<string> {
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const asked = await h.app.drive.listFolder(h.ctx(), { folder: `gdrive:folder:${IDS.folder}`, purpose: "see the folder" }) as Listed;
    expect(asked.pending?.request_id).toMatch(/^req_/);
    h.app.owner.decide(asked.pending!.request_id, "allow_once");
    return asked.pending!.request_id;
  }

  it("a file that moves to a denied folder after the list answer is left out", async () => {
    const h = hosted();
    setUp(h);
    const id = await approvedList(h);
    afterList(h.google, () => { h.google.files[IDS.file]!.parents = [denied]; });
    const r = await h.app.lifecycle.resume(h.ctx(), id) as Listed;
    expect(filesOf(r)).not.toContain(IDS.file);
    // Guard: the file was read again after the list.
    const list = h.google.calls.findIndex((u) => isTool(u, "search_files"));
    expect(h.google.calls.slice(list + 1).some((u) => isTool(u, "get_file_metadata") && new URL(u).searchParams.get("fileId") === IDS.file)).toBe(true);
  });

  it("a rule delivery: a file that moves after the list answer is left out, also into a folder that no rule denies", async () => {
    const h = hosted();
    setUp(h);
    h.google.files.other1 = { id: "other1", name: "Other", mimeType: FOLDER_MIME, parents: [IDS.upper], owners: [{ me: true }] };
    owned(h.google);
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.upper}`, "allow");
    afterList(h.google, () => { h.google.files[IDS.file]!.parents = ["other1"]; });
    const r = await h.app.drive.listFolder(h.ctx(), { folder: `gdrive:folder:${IDS.folder}`, purpose: "see the folder" }) as Listed;
    expect([r.status, r.pending]).toEqual(["ok", null]);
    expect(filesOf(r)).not.toContain(IDS.file);
  });

  it("a new version after the list answer, and a list entry without a version, are left out", async () => {
    for (const change of ["version", "none"] as const) {
      const h = hosted();
      if (change === "none") delete h.google.files[IDS.file]!.version;
      const id = await approvedList(h);
      if (change === "version") afterList(h.google, () => { h.google.files[IDS.file]!.version = "8"; });
      const r = await h.app.lifecycle.resume(h.ctx(), id) as Listed;
      expect(filesOf(r), change).not.toContain(IDS.file);
    }
  });

  it("control: an unchanged file is delivered, by approval and by rule", async () => {
    const a = hosted();
    const id = await approvedList(a);
    const r = await a.app.lifecycle.resume(a.ctx(), id) as Listed;
    expect(r.status).toBe("ok");
    expect(filesOf(r)).toContain(IDS.file);
    const b = hosted();
    owned(b.google);
    b.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "allow");
    const direct = await b.app.drive.listFolder(b.ctx(), { folder: `gdrive:folder:${IDS.folder}`, purpose: "see the folder" }) as Listed;
    expect([direct.status, direct.pending]).toEqual(["ok", null]);
    expect(filesOf(direct)).toContain(IDS.file);
  });
});

/* ---------- Finding 4: the proof binds the content revision of the parts ---------- */

type Delivered = { status: string; chats: Array<{ messages: Array<{ attachments?: Array<{ id?: string }> }> }>; pending: { request_id: string } | null };
const handlesOf = (a: Delivered) => a.chats.flatMap((c) => c.messages.flatMap((m) => (m.attachments ?? []).map((x) => x.id).filter((id): id is string => !!id)));
const attachmentCalls = (h: { google: FakeGoogle }, from: number) => h.google.calls.slice(from).filter((u) => u.includes("/attachments/"));
const search = (h: ReturnType<typeof hosted>) => h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never) as Promise<Delivered>;
async function approvedSearch(h: ReturnType<typeof hosted>): Promise<Delivered> {
  const asked = await search(h);
  expect(asked.pending?.request_id).toMatch(/^req_/);
  h.app.owner.decide(asked.pending!.request_id, "allow_once");
  const answer = await h.app.lifecycle.resume(h.ctx(), asked.pending!.request_id) as Delivered;
  expect(answer.status).toBe("ok");
  return answer;
}
async function delivered(o: HostedOptions = {}) {
  const h = hosted(o);
  const handle = handlesOf(await approvedSearch(h))[0];
  expect(handle).toMatch(/^att_/);
  return { ...h, handle: handle!, mark: h.google.calls.length };
}

describe("hosted attachment handle: the proof binds the content revision (review round 3, finding 4)", () => {
  it("other content with the same part ID and byte length gives not_available, and no bytes are read", async () => {
    const h = await delivered();
    const original = h.google.mail.parts[0]!;
    const other = "X".repeat(original.text.length);
    expect(other.length).toBe(original.text.length);
    // Another attachment in the same part: Gmail gives it another X-Attachment-Id.
    h.google.mail.parts = [{ ...original, text: other, contentId: "f_other" }];
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
    // Control: the unchanged message delivers its bytes.
    h.google.mail.parts = [original];
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
    expect(attachmentCalls(h, h.mark).length).toBe(1);
  });

  it("another internalDate, or none, at the fetch gives not_available", async () => {
    const h = await delivered();
    for (const date of ["1797242400001", null]) {
      h.google.mail.internalDate = date;
      expect(await h.app.attachments.get(h.ctx(), h.handle), String(date)).toEqual({ status: "not_available" });
    }
    expect(attachmentCalls(h, h.mark)).toEqual([]);
    h.google.mail.internalDate = "1797242400000";
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
  });

  it("a message with no content revision (no internalDate) gets no handle: the attachment is listed only", async () => {
    const google = fakeGoogle();
    google.mail.internalDate = null;
    const h = hosted({ google });
    const answer = await approvedSearch(h);
    expect(JSON.stringify(answer)).toContain(google.c.attachmentName);
    expect(handlesOf(answer)).toEqual([]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get()).toEqual({ n: 0 });
    // Review round 5, minor 29: no revision, so no download either.
    expect(attachmentCalls(h, 0)).toEqual([]);
  });

  it("the adapter: the same message gives the same revision; another content ID, internalDate or no part ID changes it", async () => {
    const google = fakeGoogle();
    const api = new GmailApiAdapter({ base: GMAIL, bearer: async () => "at-fictional-work", refresh: async () => {}, fetchImpl: google.fetch });
    const first = (await api.snapshot(IDS.message))!.parts[0]!.revision;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect((await api.body(IDS.message))!.revisions).toEqual([first]);
    expect((await api.snapshot(IDS.message))!.parts[0]!.revision).toBe(first);
    const original = google.mail.parts[0]!;
    google.mail.parts = [{ ...original, contentId: "f_other" }];
    expect((await api.snapshot(IDS.message))!.parts[0]!.revision).not.toBe(first);
    google.mail.parts = [original];
    google.mail.internalDate = "1797242400001";
    expect((await api.snapshot(IDS.message))!.parts[0]!.revision).not.toBe(first);
    google.mail.internalDate = null;
    expect((await api.snapshot(IDS.message))!.parts[0]!.revision).toBeNull();
    expect((await api.body(IDS.message))!.revisions).toEqual([null]);
    // Review round 4, nit 24: a part with no part ID has no revision, with the internalDate present.
    google.mail.internalDate = "1797242400000";
    expect((await api.snapshot(IDS.message))!.parts[0]!.revision).toBe(first);
    google.mail.parts = [{ ...original, partId: undefined }];
    const snapshot = (await api.snapshot(IDS.message))!.parts[0]!;
    expect(snapshot.part).toBe(original.attachmentId);
    expect(snapshot.revision).toBeNull();
    expect((await api.body(IDS.message))!.revisions).toEqual([null]);
  });

  it("a hosted message part with no part ID gets no handle (review round 4, nit 24)", async () => {
    const google = fakeGoogle();
    google.mail.parts = [{ ...google.mail.parts[0]!, partId: undefined }];
    const h = hosted({ google });
    const answer = await approvedSearch(h);
    expect(JSON.stringify(answer)).toContain(google.c.attachmentName);
    expect(handlesOf(answer)).toEqual([]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get()).toEqual({ n: 0 });
    // Review round 5, minor 29: no revision, so no download either.
    expect(attachmentCalls(h, 0)).toEqual([]);
  });
});
