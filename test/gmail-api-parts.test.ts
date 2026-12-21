/**
 * Review B2 (CP-2), the Gmail adapter: a stable part for each attachment, the participants of one message (format
 * metadata), and the bytes found again by part. The self-hosted reference by name and position still works.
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

  it("meta reads only the participants (format metadata, From, To, Cc)", async () => {
    const { api, google } = adapter();
    const meta = await api.meta(IDS.message);
    expect(meta).toMatchObject({ id: IDS.message, threadId: IDS.thread, from: { address: google.c.peer }, participantsValid: true });
    const url = new URL(google.calls.at(-1)!);
    expect(url.searchParams.get("format")).toBe("metadata");
    expect(url.searchParams.getAll("metadataHeaders")).toEqual(["From", "To", "Cc"]);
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
