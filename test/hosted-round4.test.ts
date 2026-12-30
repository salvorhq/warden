/**
 * Hosted no-storage, review round 4 (finding 4): the hosted attachment proof binds the sha256 digest of the bytes of
 * the part, read once at issuance. Each refusal test has a control that the unchanged case still works.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { canary, fakeGoogle, GMAIL, IDS, type FakeGoogle } from "./helpers/fake-google-fetch.js";
import { hostedApp as hosted, type HostedOptions } from "./helpers/hosted-app.js";
import { dumpAll } from "./helpers/sqlite-dump.js";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

type Delivered = { status: string; chats: Array<{ messages: Array<{ attachments?: Array<{ id?: string }> }> }>; pending: { request_id: string } | null };
const handlesOf = (a: Delivered) => a.chats.flatMap((c) => c.messages.flatMap((m) => (m.attachments ?? []).map((x) => x.id).filter((id): id is string => !!id)));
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
async function delivered(o: HostedOptions = {}) {
  const h = hosted(o);
  const handle = handlesOf(await approvedSearch(h))[0];
  expect(handle).toMatch(/^att_/);
  return { ...h, handle: handle!, mark: h.google.calls.length };
}
/** A search that lists the attachment and issues no handle. */
async function refused(h: ReturnType<typeof hosted>) {
  const answer = await approvedSearch(h);
  expect(JSON.stringify(answer)).toContain(h.google.c.attachmentName);
  expect(handlesOf(answer)).toEqual([]);
  expect(h.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get()).toEqual({ n: 0 });
}
const revisionOf = async (google: FakeGoogle) =>
  (await new GmailApiAdapter({ base: GMAIL, bearer: async () => "at-fictional-work", refresh: async () => {}, fetchImpl: google.fetch }).snapshot(IDS.message))!.parts[0]!.revision;

describe("hosted attachment handle: the proof binds the digest of the bytes (review round 4, finding 4)", () => {
  it("other bytes of the same length, with the same message metadata, give not_available and no bytes", async () => {
    const h = await delivered();
    // The cost: one attachment read for each attachment at issuance.
    expect(attachmentCalls(h)).toHaveLength(1);
    const original = h.google.mail.parts[0]!;
    const before = await revisionOf(h.google);
    const other = canary("otherbytes").padEnd(original.text.length, "x").slice(0, original.text.length);
    expect(other.length).toBe(original.text.length);
    expect(other).not.toBe(original.text);
    // Only the bytes change: the same part ID, attachment ID, X-Attachment-Id, size field and internalDate.
    h.google.mail.parts = [{ ...original, text: other }];
    expect(await revisionOf(h.google)).toBe(before);
    const mark = h.google.calls.length;
    const answer = await h.app.attachments.get(h.ctx(), h.handle);
    expect(answer).toEqual({ status: "not_available" });
    // Guard: the fetch read the other bytes and then refused them.
    expect(attachmentCalls(h, mark)).toHaveLength(1);
    expect(JSON.stringify(answer)).not.toContain(other);
    // Control: the original bytes deliver.
    h.google.mail.parts = [original];
    const ok = await h.app.attachments.get(h.ctx(), h.handle);
    expect(ok.status).toBe("ok");
    expect((ok as { data: Buffer }).data.toString("utf8")).toBe(original.text);
  });

  it("the Bcc of a draft counts: a denied person and a header that Warden cannot read give no bytes (HAR-130)", async () => {
    const quiet = "quiet@hidden.example";
    const start = async () => { const google = fakeGoogle(); Object.assign(google.mail, { labelIds: ["DRAFT"], bcc: quiet }); return delivered({ google }); };
    const h = await start();
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
    const mark = h.google.calls.length;
    h.google.mail.bcc = "broken <";
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).not.toBe("ok");
    h.google.mail.bcc = quiet;
    h.app.rules.setOwnerRule("*", `email://addr/${quiet}`, "deny", "*");
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).not.toBe("ok");
    expect(attachmentCalls(h, mark)).toEqual([]);
  });

  it("the Bcc of an ordinary email without labels does not count, and its attachment stays available (HAR-130)", async () => {
    const quiet = "quiet@hidden.example";
    for (const bcc of [quiet, "broken <"]) {
      const google = fakeGoogle(); Object.assign(google.mail, { labelIds: [], bcc });
      const h = hosted({ google });
      h.app.rules.setOwnerRule("*", `email://addr/${quiet}`, "deny", "*");
      const handle = handlesOf(await approvedSearch(h))[0];
      expect(handle).toMatch(/^att_/);
      expect((await h.app.attachments.get(h.ctx(), handle!)).status).toBe("ok");
    }
    // The owner archives the email after the delivery, so the fetch is the first read that sees its Bcc.
    const google = fakeGoogle(); google.mail.bcc = quiet;
    const h = await delivered({ google });
    h.app.rules.setOwnerRule("*", `email://addr/${quiet}`, "deny", "*");
    google.mail.labelIds = [];
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
  });

  it("the Bcc of a draft without labels counts at the fetch (HAR-130)", async () => {
    const quiet = "quiet@hidden.example";
    for (const labelIds of [["DRAFT"], []]) {
      const google = fakeGoogle(); Object.assign(google.mail, { labelIds, bcc: quiet, listedDraft: true });
      const h = await delivered({ google });
      google.mail.labelIds = [];
      expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
      const mark = h.google.calls.length;
      h.app.rules.setOwnerRule("*", `email://addr/${quiet}`, "deny", "*");
      expect((await h.app.attachments.get(h.ctx(), h.handle)).status).not.toBe("ok");
      expect(attachmentCalls(h, mark)).toEqual([]);
    }
  });

  it("with two parts, other bytes in the other part do not stop this part, and other bytes in this part do", async () => {
    const h = hosted({ google: fakeGoogle(undefined, { duplicate: true }) });
    const handles = handlesOf(await approvedSearch(h));
    expect(handles).toHaveLength(2);
    expect(attachmentCalls(h)).toHaveLength(2);
    const [first, second] = h.google.mail.parts;
    h.google.mail.parts = [first!, { ...second!, text: "y".repeat(second!.text.length) }];
    expect((await h.app.attachments.get(h.ctx(), handles[0]!)).status).toBe("ok");
    expect(await h.app.attachments.get(h.ctx(), handles[1]!)).toEqual({ status: "not_available" });
  });

  it("no handle when the bytes cannot be read at issuance", async () => {
    const google = fakeGoogle();
    google.mail.attachmentStatus = 503;
    const h = hosted({ google });
    await refused(h);
    // Guard: the issuance tried the read.
    expect(attachmentCalls(h).length).toBeGreaterThanOrEqual(1);
    // Control: the same message with readable bytes gets a handle.
    await delivered();
  });

  it("no handle over the attachment size cap: by the size field (no read) and by the bytes (no size field)", async () => {
    const small = (c: { attachments: { max_bytes: number } }) => { c.attachments.max_bytes = 10; };
    const sized = hosted({ config: small as never });
    await refused(sized);
    expect(attachmentCalls(sized)).toEqual([]);
    const google = fakeGoogle();
    google.mail.parts = [{ ...google.mail.parts[0]!, size: null }];
    const unsized = hosted({ google, config: small as never });
    await refused(unsized);
    expect(attachmentCalls(unsized)).toHaveLength(1);
    // Control: the same cap with bytes under it.
    const tiny = fakeGoogle();
    tiny.mail.parts = [{ ...tiny.mail.parts[0]!, text: "tiny" }];
    await delivered({ google: tiny, config: small as never });
  });

  it("no handle when the adapter gives no file parts for the digest read", async () => {
    const body = GmailApiAdapter.prototype.body;
    vi.spyOn(GmailApiAdapter.prototype, "body").mockImplementation(async function (this: GmailApiAdapter, id: string) {
      const out = await body.call(this, id);
      if (out) delete out.files;
      return out;
    });
    const h = hosted();
    await refused(h);
    expect(attachmentCalls(h)).toEqual([]);
  });

  it("the issuance read stops at the call signal", async () => {
    const google = fakeGoogle();
    const api = new GmailApiAdapter({ base: GMAIL, bearer: async () => "at-fictional-work", refresh: async () => {}, fetchImpl: google.fetch });
    const part = (await api.snapshot(IDS.message))!.parts[0]!;
    const stop = new AbortController();
    stop.abort();
    await expect(api.partBytes(IDS.message, part, 1_000_000, { signal: stop.signal })).rejects.toThrow();
    // Control: with a live signal the bytes come.
    expect(await api.partBytes(IDS.message, part, 1_000_000, { signal: new AbortController().signal })).toMatchObject({ size: google.c.attachmentText.length });
  });

  it("the bytes read at issuance and at the fetch are not stored: no canary, no base64 and no digest in any table", async () => {
    const h = await delivered();
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
    const text = h.google.c.attachmentText;
    const forms = [text, Buffer.from(text).toString("base64"), Buffer.from(text).toString("base64url"), createHash("sha256").update(text).digest("hex")];
    const cells = dumpAll(h.db);
    // Guard: the dump read the handle row.
    expect(cells.some((c) => c.table === "attachment_handles" && c.value.includes(h.handle))).toBe(true);
    expect(cells.filter((c) => forms.some((f) => c.value.toLowerCase().includes(f.toLowerCase())))).toEqual([]);
    expect(h.store()).toEqual([]);
  });
});
