/**
 * Review B2 (CP-2), the Gmail adapter: a stable part for each attachment, one snapshot of a message (participants and
 * parts from one read), and the bytes of a snapshot part. The self-hosted reference by name and position still works.
 */
import { describe, expect, it } from "vitest";
import { HOSTED_EMAIL_LOCATOR_KEYS } from "../src/attachments.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { fakeGoogle, GMAIL, IDS } from "./helpers/fake-google-fetch.js";

function adapter() {
  const google = fakeGoogle();
  const api = new GmailApiAdapter({ base: GMAIL, bearer: async () => "at-fictional-work", refresh: async () => {}, fetchImpl: google.fetch });
  return { api, google };
}

describe("GmailApiAdapter: stable attachment parts (review B2)", () => {
  it("body lists the stable part of each attachment next to the attachments, in the same order", async () => {
    const { api, google } = adapter();
    const body = await api.body(IDS.message);
    expect(body!.attachments).toEqual([{ name: google.c.attachmentName, type: "application/pdf", size: google.c.attachmentText.length }]);
    expect(body!.parts).toEqual([IDS.part]);
  });

  it("snapshot reads the participants and the file parts from ONE message read (review round 1, M4)", async () => {
    const { api, google } = adapter();
    const before = google.calls.length;
    const snapshot = await api.snapshot(IDS.message);
    expect(google.calls.length - before).toBe(1);
    expect(new URL(google.calls.at(-1)!).searchParams.get("format")).toBe("full");
    expect(snapshot!.meta).toMatchObject({ id: IDS.message, threadId: IDS.thread, from: { address: google.c.peer }, participantsValid: true });
    expect(snapshot!.meta.to.map((a) => a.address)).toEqual([google.c.owner, google.c.toPeer]);
    expect(snapshot!.meta.cc.map((a) => a.address)).toEqual([google.c.ccPeer]);
    expect(snapshot!.parts.map((p) => [p.part, p.attachmentId])).toEqual([[IDS.part, IDS.attachment]]);
    google.mail.gone = true;
    expect(await api.snapshot(IDS.message)).toBeNull();
    google.mail.gone = false; google.mail.otherId = true;
    await expect(api.snapshot(IDS.message)).rejects.toThrow("another message");
  });

  it("partBytes reads the part of the snapshot, and refuses an answer of another size", async () => {
    const { api, google } = adapter();
    const snapshot = await api.snapshot(IDS.message);
    expect(await api.partBytes(IDS.message, snapshot!.parts[0]!, 1_000_000)).toMatchObject({ name: google.c.attachmentName, type: "application/pdf",
      size: google.c.attachmentText.length });
    google.mail.attachmentSize = google.c.attachmentText.length + 1;
    await expect(api.partBytes(IDS.message, snapshot!.parts[0]!, 1_000_000)).rejects.toThrow("another size");
    google.mail.attachmentSize = undefined;
    await expect(api.partBytes(IDS.message, { ...snapshot!.parts[0]!, size: 3 }, 1_000_000)).rejects.toThrow("does not fit");
    expect(await api.partBytes(IDS.message, { ...snapshot!.parts[0]!, size: 2_000_000 }, 1_000_000)).toEqual({ tooLarge: 2_000_000 });
  });

  it("attachment finds the file by its part, and by its name as before", async () => {
    const { api, google } = adapter();
    const byPart = await api.attachment(IDS.message, { part: IDS.part, nth: 0 }, 1_000_000);
    expect(byPart).toMatchObject({ name: google.c.attachmentName, type: "application/pdf" });
    const byName = await api.attachment(IDS.message, { name: google.c.attachmentName, nth: 0 }, 1_000_000);
    expect(byName).toMatchObject({ name: google.c.attachmentName });
    expect(await api.attachment(IDS.message, { part: "9", nth: 0 }, 1_000_000)).toBeNull();
    expect(await api.attachment(IDS.message, { part: IDS.part, nth: 1 }, 1_000_000)).toBeNull();
  });

  it("the hosted locator keys are exactly account, message, part and nth", () => {
    expect([...HOSTED_EMAIL_LOCATOR_KEYS]).toEqual(["account", "message", "part", "nth"]);
    expect(Object.isFrozen(HOSTED_EMAIL_LOCATOR_KEYS)).toBe(true);
  });
});
