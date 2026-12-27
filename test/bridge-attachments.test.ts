import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dispatcher } from "../src/bridge/local/dispatch.js";
import { fitText } from "../src/bridge/local/whatsapp.js";
import { mediaType, safeWhatsAppName } from "../src/attachments.js";
import { BRIDGE_LIMITS } from "../src/bridge/protocol.js";
import { utf8Bytes } from "../src/bridge/validate.js";
import type { TextResult } from "../src/ports/attachment-text.js";
import { ExtractSlots, extractText } from "../src/extract/run.js";
import { ARGS, fakeWhatsApp, requestOf } from "./helpers/bridge.js";

interface Answer { ok: boolean; result?: { kind: string; name?: string; type?: string; size?: number; data?: string; text?: TextResult }; error?: { code: string } }
function setup(text?: TextResult, paused: () => boolean = () => false) {
  const fake = fakeWhatsApp(text);
  const dispatcher = new Dispatcher({ whatsapp: fake.local, access: { policy: () => ({ allow: null, deny: new Set() }), paused, generation: () => "" } });
  const get = async (args: object = {}, ms = 14_000, maxAttachmentBytes: number = BRIDGE_LIMITS.maxAttachmentBytes, maxMessageBytes: number = BRIDGE_LIMITS.maxMessageBytes) => {
    const encoded = await dispatcher.handle(requestOf("get_attachment", { ...ARGS.attachment, ...args }, ms), new AbortController().signal, { maxAttachmentBytes, maxMessageBytes });
    expect(utf8Bytes(encoded)).toBeLessThanOrEqual(maxMessageBytes);
    return JSON.parse(encoded) as Answer;
  };
  const give = (name: string, size: number, type = "") => fake.source.attachment.mockResolvedValueOnce({ name, type, size, data: Buffer.alloc(size, 7) });
  return { ...fake, get, give };
}

describe("attachments of the local bridge", () => {
  it.each([0, 1, 524_287, 524_288])("sends %i bytes in one message", async (size) => {
    const t = setup();
    t.give("a.pdf", size);
    const { result } = await t.get();
    expect(result).toMatchObject({ kind: "bytes", name: "a.pdf", type: "application/pdf", size });
    expect(Buffer.from(result!.data!, "base64")).toHaveLength(size);
    if (size === 524_288) expect(result!.data!.length).toBe(BRIDGE_LIMITS.maxAttachmentBase64);
  });

  it("sends the size only for a larger file", async () => {
    const t = setup();
    t.source.attachment.mockResolvedValueOnce({ tooLarge: 524_289 });
    expect((await t.get()).result).toEqual({ kind: "too_large", size: 524_289 });
    // The reader names one size and gives more bytes: the bytes that arrived decide.
    t.source.attachment.mockResolvedValueOnce({ name: "a.pdf", type: "", size: 3, data: Buffer.alloc(524_289) });
    expect((await t.get()).result).toEqual({ kind: "too_large", size: 524_289 });
    t.give("a.pdf", 11);
    expect((await t.get({ maxBytes: 10 })).result).toEqual({ kind: "too_large", size: 11 });
  });

  it("never asks the reader for more than the limit", async () => {
    const t = setup();
    expect(await t.get({ maxBytes: 524_289 })).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
    expect(t.touched()).toBe(0);
    await t.get();
    expect(t.source.attachment).toHaveBeenCalledWith(expect.any(String), 4, 524_288);
  });

  it("gives missing for an absent file and for a type that Warden does not support", async () => {
    const t = setup();
    t.source.attachment.mockResolvedValueOnce(null);
    expect((await t.get()).result).toEqual({ kind: "missing" });
    t.give("run.exe", 3, "application/x-msdownload");
    expect((await t.get()).result).toEqual({ kind: "missing" });
  });

  it("takes the type from the extension and cleans the name", async () => {
    const t = setup();
    t.give("../../private/photo.jpg", 3, "text/html");
    expect((await t.get()).result).toMatchObject({ name: "photo.jpg", type: "image/jpeg" });
  });

  it("extracts text on this Mac and sends no bytes", async () => {
    const t = setup();
    const { result } = await t.get({ format: "text" });
    expect(result).toEqual({ kind: "text", name: "example.pdf", type: "application/pdf", size: 3, text: { status: "ok", chars: 4, truncated: false, text: "text" } });
    expect(t.extract).toHaveBeenCalledOnce();
    expect(t.transcribe).not.toHaveBeenCalled();
    t.give("note.opus", 3);
    expect((await t.get({ format: "text" })).result).toMatchObject({ kind: "text", type: "audio/ogg" });
    expect(t.transcribe).toHaveBeenCalledOnce();
  });

  it("clamps the time of the extractor to the deadline and keeps the local limits", async () => {
    const t = setup();
    await t.get({ format: "text" }, 5_000);
    const [, , limits, run] = t.extract.mock.calls[0]!;
    expect(limits.timeoutMs).toBeLessThanOrEqual(5_000);
    expect(limits).toMatchObject({ sandbox: true, maxChars: 200_000 });
    expect(run.signal).toBeInstanceOf(AbortSignal);
    await t.get({ format: "text" }, 130_000);
    expect(t.extract.mock.calls[1]![2].timeoutMs).toBe(15_000);
    t.give("note.opus", 3);
    await t.get({ format: "text" }, 60_000);
    const audio = t.transcribe.mock.calls[0]![2].timeoutMs;
    expect(audio).toBeGreaterThan(30_000);
    expect(audio).toBeLessThanOrEqual(60_000);
  });

  it.each(["unsupported", "failed", "timeout", "busy", "unavailable"] as const)("passes the status %s with no text", async (status) => {
    const t = setup({ status, chars: 9, truncated: true, text: "partial" });
    expect((await t.get({ format: "text" })).result!.text).toEqual({ status, chars: 0, truncated: false });
  });

  it("cuts a text that does not fit one message and says so", async () => {
    // One control character needs six bytes in JSON.
    const text = "\u0001".repeat(200_000);
    const t = setup({ status: "ok", chars: text.length, truncated: false, text });
    const { result } = await t.get({ format: "text" });
    expect(result!.text!.truncated).toBe(true);
    expect(result!.text!.chars).toBe(result!.text!.text!.length);
    expect(result!.text!.chars).toBeGreaterThan(170_000);
  });

  it("cuts at a whole character", () => {
    const cut = fitText({ status: "ok", chars: 6, truncated: false, text: "\u{1f600}\u{1f600}\u{1f600}" }, 13);
    expect(cut).toEqual({ status: "ok", chars: 4, truncated: true, text: "\u{1f600}\u{1f600}" });
    expect(fitText({ status: "ok", chars: 1, truncated: false, text: "\ud800" }).text).toBe("\ufffd");
  });
});

describe("the 30 seconds of a document", () => {
  afterEach(() => { vi.useRealTimers(); });
  /** The real queue of the extractor with one slot, and a worker that answers after `workMs`. */
  function queued(workMs: number) {
    vi.useFakeTimers();
    const t = setup();
    const slots = new ExtractSlots(1);
    const killed = vi.fn();
    const spawn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { end: () => {} }), exitCode: null, signalCode: null,
        kill: () => { killed(); clearTimeout(timer); child.emit("close", null); return true; } });
      const timer = setTimeout(() => { child.stdout.emit("data", Buffer.from(JSON.stringify({ ok: true, text: "text", truncated: false }))); child.emit("close", 0); }, workMs);
      return child as unknown as ChildProcess;
    });
    t.extract.mockImplementation((type, bytes, limits, run) => extractText(type, bytes, { ...limits, sandbox: false }, { ...run, slots, spawn }));
    const start = async (busyMs: number) => {
      const release = await slots.take(8, undefined) as () => void;
      setTimeout(release, busyMs);
      let answer: Answer | undefined;
      void t.get({ format: "text" }, 130_000).then((r) => { answer = r; });
      return () => answer;
    };
    return { ...t, start, slots, spawn, killed };
  }

  it("include the wait for a free extractor: a worker that started late is stopped", async () => {
    const q = queued(14_000);
    const answer = await q.start(20_000);
    await vi.advanceTimersByTimeAsync(29_900);
    expect(q.spawn).toHaveBeenCalledOnce();
    expect(answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(answer()).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
    expect(q.killed).toHaveBeenCalledOnce();
    expect(q.slots.state).toEqual({ running: 0, waiting: 0 });
  });

  it("end a job that still waits, and it leaves the queue", async () => {
    const q = queued(1_000);
    const answer = await q.start(60_000);
    await vi.advanceTimersByTimeAsync(30_100);
    expect(answer()).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
    expect(q.spawn).not.toHaveBeenCalled();
    expect(q.slots.state).toEqual({ running: 1, waiting: 0 });
  });

  it.each([["example.pdf", false], ["note.opus", true]] as const)("count from the arrival of the request, with the check of the reader and the read: %s", async (name, ok) => {
    const q = queued(14_000);
    const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    q.source.available.mockImplementation(() => after(9_000, true));
    q.source.attachment.mockImplementation(() => after(9_000, { name, type: "", size: 3, data: Buffer.from("abc") }));
    q.transcribe.mockImplementation(() => after(14_000, { status: "ok" as const, chars: 4, truncated: false, text: "text" }));
    const answer = await q.start(0);
    await vi.advanceTimersByTimeAsync(29_900);
    expect(answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    if (!ok) {
      expect(answer()).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
      expect(q.killed).toHaveBeenCalledOnce();
      expect(q.slots.state).toEqual({ running: 0, waiting: 0 });
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(answer()!.ok).toBe(ok);
  });

  it("start no extraction when the read alone used them", async () => {
    const q = queued(1_000);
    q.source.attachment.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ name: "a.pdf", type: "", size: 3, data: Buffer.from("abc") }), 31_000)));
    const answer = await q.start(0);
    await vi.advanceTimersByTimeAsync(31_100);
    expect(answer()).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
    expect(q.extract).not.toHaveBeenCalled();
  });

  it("leave a short wait alone", async () => {
    const q = queued(5_000);
    const answer = await q.start(20_000);
    await vi.advanceTimersByTimeAsync(25_100);
    expect(answer()).toMatchObject({ ok: true, result: { kind: "text", text: { status: "ok", text: "text" } } });
  });
});

describe("a file of 5 MiB", () => {
  it("is refused by its size, and nobody reads its contents", async () => {
    const size = 5 * 1024 * 1024;
    const contents = vi.fn(() => Buffer.alloc(size, 7));
    for (const format of [{}, { format: "text" }]) {
      const t = setup();
      // As the reader: it compares the size of the file with the limit of the request, and only then reads the file.
      t.source.attachment.mockImplementation(async (_message, _item, maxBytes) => size > maxBytes ? { tooLarge: size } : { name: "a.pdf", type: "", size, data: contents() });
      expect((await t.get(format)).result).toEqual({ kind: "too_large", size });
      expect(t.source.attachment).toHaveBeenCalledWith(expect.any(String), 4, 524_288);
      expect(t.extract).not.toHaveBeenCalled();
    }
    expect(contents).not.toHaveBeenCalled();
  });
});

describe("a pause during the extraction", () => {
  it.each([["example.pdf", "extract"], ["note.opus", "transcribe"]] as const)("discards the text of %s", async (name, method) => {
    let paused = false;
    const t = setup(undefined, () => paused);
    t.give(name, 3);
    t[method].mockImplementation(async () => { paused = true; return { status: "ok", chars: 6, truncated: false, text: "secret" }; });
    const answer = await t.get({ format: "text" });
    expect(t[method]).toHaveBeenCalledOnce();
    expect(answer).toMatchObject({ ok: false, error: { code: "BRIDGE_PAUSED" } });
    expect(JSON.stringify(answer)).not.toContain("secret");
  });
});

describe("a lower attachment limit of the handshake", () => {
  it("reaches the reader, and a file over it does not leave the Mac", async () => {
    const t = setup();
    t.give("a.pdf", 3);
    const over = await t.get({}, 14_000, 2);
    expect(t.source.attachment).toHaveBeenLastCalledWith(expect.any(String), 4, 2);
    expect(over).toMatchObject({ ok: false, error: { code: "ATTACHMENT_TOO_LARGE" } });
    t.source.attachment.mockResolvedValueOnce({ tooLarge: 3 });
    expect(await t.get({}, 14_000, 2)).toMatchObject({ ok: false, error: { code: "ATTACHMENT_TOO_LARGE" } });
    // Over the limit of the request too: the usual answer with the size.
    t.source.attachment.mockResolvedValueOnce({ tooLarge: 3 });
    expect((await t.get({ maxBytes: 2 }, 14_000, 2)).result).toEqual({ kind: "too_large", size: 3 });
    t.give("a.pdf", 2);
    expect((await t.get({}, 14_000, 2)).result).toMatchObject({ kind: "bytes", size: 2 });
  });
});

describe("a lower message limit of the handshake", () => {
  const LIMIT = 4_000;
  it.each([["plain text", "a"], ["control characters", "\u0001"], ["three-byte characters", "\u20ac"], ["surrogate pairs", "\u{1f600}"], ["mixed characters", "a\u{1f600}\"\u20ac"]])("cuts %s to one message and says so", async (_name, part) => {
    const text = part.repeat(10_000);
    // A long name also takes room in the message.
    for (const name of ["a.pdf", `${"\u20ac".repeat(300)}.pdf`]) {
      const t = setup({ status: "ok", chars: text.length, truncated: false, text });
      t.give(name, 3);
      const answer = await t.get({ format: "text" }, 14_000, 900, LIMIT);
      expect(answer).toMatchObject({ ok: true, result: { kind: "text", text: { status: "ok", truncated: true } } });
      const cut = answer.result!.text!;
      expect(cut.chars).toBe(cut.text!.length);
      expect(cut.text!.isWellFormed()).toBe(true);
      expect(text.startsWith(cut.text!)).toBe(true);
      // It uses the room: less than one more part of the text would fit, plus the spare digits of the count.
      expect(utf8Bytes(JSON.stringify(answer))).toBeGreaterThan(LIMIT - 30);
    }
  });

  it("keeps a text that fits, to the last byte", async () => {
    const sized = async (length: number) => (await setup({ status: "ok", chars: length, truncated: false, text: "a".repeat(length) }).get({ format: "text" }, 14_000, 900, LIMIT));
    const envelope = utf8Bytes(JSON.stringify(await sized(1_000))) - 1_000;
    expect((await sized(LIMIT - envelope)).result!.text).toMatchObject({ truncated: false, chars: LIMIT - envelope });
    expect((await sized(LIMIT - envelope + 1)).result!.text).toMatchObject({ truncated: true });
  });
});

describe("a long file name", () => {
  it.each([["jpg", "image/jpeg"], ["HEIC", "image/heic"], ["opus", "audio/ogg"], ["mp4", "video/mp4"], ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]])("keeps .%s at 200 characters", async (extension, type) => {
    const t = setup();
    t.give(`${"n".repeat(300)}.${extension}`, 3);
    const { result } = await t.get();
    expect(result).toMatchObject({ kind: "bytes", type, name: `${"n".repeat(199 - extension.length)}.${extension}` });
    expect(result!.name).toHaveLength(200);
    expect(mediaType(result!.name!, "")).toBe(type);
  });

  it("is stable when it goes through safeWhatsAppName again", () => {
    for (const name of [`${"n".repeat(300)}.jpg`, `${"n".repeat(195)} ${"n".repeat(50)}.jpg`, `${"n".repeat(199)} ${"n".repeat(50)}`, `${"n".repeat(300)}.unknown`, "short.pdf"]) {
      const safe = safeWhatsAppName(name);
      expect(safe.length).toBeLessThanOrEqual(200);
      expect(safeWhatsAppName(safe)).toBe(safe);
    }
    expect(safeWhatsAppName(`${"n".repeat(300)}.unknown`)).toBe("n".repeat(200));
  });
});
