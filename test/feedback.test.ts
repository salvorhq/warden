import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SqliteAuditLog } from "../src/audit.js";
import { openDb } from "../src/db.js";
import { FeedbackStore, MAX_ATTACHMENT_BYTES } from "../src/feedback.js";
import { makeApp } from "./helpers.js";

const bytes = Buffer.from([0, 1, 2, 127, 128, 255]);
const file = { filename: "sample.bin", mime_type: "application/octet-stream", data_base64: bytes.toString("base64") };

describe("feedback storage", () => {
  it("preserves text and binary attachments after a restart without exposing content in the audit", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-feedback-"));
    let db = openDb(join(dir, "warden.db"));
    try {
      const time = "2026-10-13T12:00:00.000Z";
      const message = "  The approval form needs a clearer label.\nPlease keep this text.  ";
      const receipt = new FeedbackStore(db, new SqliteAuditLog(db), () => new Date(time))
        .submit("example-agent", { message, attachments: [file] });
      expect(receipt).toMatchObject({ status: "received", created_at: time, attachment_count: 1 });
      db.close();
      db = openDb(join(dir, "warden.db"));
      const audit = new SqliteAuditLog(db);
      const store = new FeedbackStore(db, audit);
      const saved = store.get(receipt.feedback_id)!;
      expect(saved).toMatchObject({ agent: "example-agent", message, created_at: time });
      expect(saved.attachments).toEqual([{ id: expect.stringMatching(/^att_/), filename: file.filename,
        mime_type: file.mime_type, size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }]);
      expect(store.attachment(saved.attachments[0]!.id)!.data).toEqual(bytes);
      expect(store.list()).toEqual([{ id: receipt.feedback_id, agent: "example-agent", created_at: time, attachment_count: 1 }]);
      const entry = audit.tail(1)[0]!.entry;
      expect(entry).toMatchObject({ agent: "example-agent", tool: "submit_feedback", feedback: {
        id: receipt.feedback_id, attachment_count: 1, total_bytes: bytes.length,
      } });
      for (const value of [message, file.filename, file.data_base64]) expect(JSON.stringify(entry)).not.toContain(value);
      expect(audit.verify()).toEqual({ ok: true });
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("rolls back the message and every attachment if the audit write fails", () => {
    const app = makeApp();
    const append = vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("audit failure"); });
    expect(() => app.feedback.submit("example", { message: "A fictional issue", attachments: [file] })).toThrow("audit failure");
    expect(app.feedback.list()).toEqual([]);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM feedback_attachments").get()).toEqual({ n: 0 });
    append.mockRestore();
  });

  it("rolls back the message and earlier files if an attachment write fails", () => {
    const app = makeApp();
    app.db.exec(`CREATE TRIGGER fail_attachment BEFORE INSERT ON feedback_attachments
      WHEN NEW.filename = 'second.bin' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
    expect(() => app.feedback.submit("example", { message: "A fictional issue", attachments: [file, { ...file, filename: "second.bin" }] }))
      .toThrow("fixture failure");
    expect(app.feedback.list()).toEqual([]);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM feedback_attachments").get()).toEqual({ n: 0 });
    expect(app.audit.tail(10)).toEqual([]);
  });

  it.each(["%invalid", "Zg", "Zg=", "Zh==", "Zg==\n", "data:text/plain;base64,Zg==", "____"])("rejects malformed base64: %s", data_base64 => {
    const app = makeApp();
    expect(() => app.feedback.submit("example", { message: "An issue", attachments: [{ ...file, data_base64 }] })).toThrow(/base64/);
    expect(app.feedback.list()).toEqual([]);
    expect(app.audit.tail(10)).toEqual([]);
  });

  it.each(["../sample.bin", "..", "a/b", "a\\b", "a\n.txt", "\u0000file", " "])("rejects unsafe filenames: %s", filename => {
    const app = makeApp();
    expect(() => app.feedback.submit("example", { message: "An issue", attachments: [{ ...file, filename }] })).toThrow(/invalid/);
    expect(app.feedback.list()).toEqual([]);
  });

  it("enforces text, file count, MIME type, individual size, and combined size limits", () => {
    const app = makeApp();
    const submit = (input: Parameters<typeof app.feedback.submit>[1]) => app.feedback.submit("example", input);
    expect(() => submit({ message: " \n " })).toThrow();
    expect(() => submit({ message: "x".repeat(10_001) })).toThrow();
    expect(() => submit({ message: "An issue", attachments: Array(6).fill(file) })).toThrow();
    expect(() => submit({ message: "An issue", attachments: [{ ...file, mime_type: "text/plain\n" }] })).toThrow();
    const maxFile = { ...file, data_base64: Buffer.alloc(MAX_ATTACHMENT_BYTES).toString("base64") };
    expect(() => submit({ message: "An issue", attachments: [{ ...file,
      data_base64: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString("base64") }] })).toThrow();
    expect(() => submit({ message: "An issue", attachments: [maxFile, maxFile, file] })).toThrow(/10 MiB/);
    expect(app.feedback.list()).toEqual([]);
    expect(submit({ message: "x".repeat(10_000), attachments: [maxFile, maxFile] }).attachment_count).toBe(2);
  });

  it("accepts text without attachments, empty files, and duplicate filenames", () => {
    const app = makeApp();
    expect(app.feedback.submit("example", { message: "An issue" }).attachment_count).toBe(0);
    const result = app.feedback.submit("example", { message: "Another issue", attachments: [file, { ...file, data_base64: "" }] });
    const saved = app.feedback.get(result.feedback_id)!;
    expect(saved.attachments.map(a => a.size_bytes)).toEqual([bytes.length, 0]);
    expect(new Set(saved.attachments.map(a => a.id)).size).toBe(2);
    expect(app.feedback.list(1)[0]!.id).toBe(result.feedback_id);
    expect(() => app.feedback.list(0)).toThrow();
    expect(app.feedback.get("missing")).toBeUndefined();
    expect(app.feedback.attachment("missing")).toBeUndefined();
  });
});
