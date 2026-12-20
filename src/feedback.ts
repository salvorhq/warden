import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuditLog } from "./audit.js";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_FEEDBACK_BYTES = 10 * 1024 * 1024;
export const MAX_FEEDBACK_BODY = 16 * 1024 * 1024;

export const feedbackInput = {
  message: z.string().max(10_000).refine(value => value.trim().length > 0, "The feedback message must not be empty.")
    .describe("The user's feedback about Warden. Preserve the user's words."),
  attachments: z.array(z.object({
    filename: z.string().min(1).max(255)
      .refine(value => value.trim().length > 0 && value !== "." && value !== ".." && !/[\\/\x00-\x1f\x7f]/.test(value),
        "Use a filename without a path or control characters."),
    mime_type: z.string().min(3).max(127).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/)
      .describe("The media type, such as image/png or application/octet-stream."),
    data_base64: z.string().max(4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3))
      .describe("The complete file bytes as standard base64, with padding and no whitespace. At most 5 MiB per file."),
  }).strict()).max(5).optional().describe("Up to five user-supplied files, at most 10 MiB in total."),
};

const inputSchema = z.object(feedbackInput).strict();
export type FeedbackInput = z.infer<typeof inputSchema>;
export interface FeedbackReceipt {
  status: "received";
  feedback_id: string;
  created_at: string;
  attachment_count: number;
}
interface FeedbackRow { id: string; agent: string; message: string; created_at: string }
export interface AttachmentMeta { id: string; filename: string; mime_type: string; size_bytes: number; sha256: string }

export class FeedbackInputError extends Error {}

export class FeedbackStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly audit: AuditLog,
    private readonly now: () => Date = () => new Date(),
  ) {}

  submit(agent: string, input: FeedbackInput): FeedbackReceipt {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw new FeedbackInputError("The feedback message or attachments are invalid. Check the tool input limits.");
    const { message, attachments = [] } = parsed.data;
    let total = 0;
    const files = attachments.map(attachment => {
      // Buffer.from accepts malformed base64. A round trip rejects it, including noncanonical padding bits.
      const data = Buffer.from(attachment.data_base64, "base64");
      if (data.toString("base64") !== attachment.data_base64) {
        throw new FeedbackInputError("Use standard base64 with padding and no whitespace for each attachment.");
      }
      total += data.length;
      if (data.length > MAX_ATTACHMENT_BYTES || total > MAX_FEEDBACK_BYTES) {
        throw new FeedbackInputError("Attachments must not exceed 5 MiB per file or 10 MiB in total.");
      }
      return { ...attachment, data, id: `att_${randomUUID()}`, sha256: createHash("sha256").update(data).digest("hex") };
    });
    const id = `fb_${randomUUID()}`;
    const created_at = this.now().toISOString();
    return this.db.transaction(() => {
      statement(this.db, "INSERT INTO feedback (id, agent, message, created_at) VALUES (?, ?, ?, ?)")
        .run(id, agent, message, created_at);
      const insert = statement(this.db, `INSERT INTO feedback_attachments
        (id, feedback_id, filename, mime_type, size_bytes, sha256, data) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      for (const file of files) insert.run(file.id, id, file.filename, file.mime_type, file.data.length, file.sha256, file.data);
      this.audit.append({
        ts: created_at, agent, tool: "submit_feedback", question: null, purpose: null, task_id: null,
        jev: null, items: [], approval_path: "none", weak: false, status: "received", request_id: null,
        feedback: { id, attachment_count: files.length, total_bytes: total },
      });
      return { status: "received" as const, feedback_id: id, created_at, attachment_count: files.length };
    }).immediate();
  }

  // Owner-only access. No MCP read or list tool exposes feedback or attachment content.
  list(limit = 20): Array<Omit<FeedbackRow, "message"> & { attachment_count: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("The count must be an integer from 1 to 1000.");
    return statement(this.db, `SELECT f.id, f.agent, f.created_at,
      (SELECT COUNT(*) FROM feedback_attachments a WHERE a.feedback_id = f.id) AS attachment_count
      FROM feedback f ORDER BY f.rowid DESC LIMIT ?`).all(limit) as Array<Omit<FeedbackRow, "message"> & { attachment_count: number }>;
  }

  get(id: string): (FeedbackRow & { attachments: AttachmentMeta[] }) | undefined {
    const row = statement(this.db, "SELECT id, agent, message, created_at FROM feedback WHERE id = ?").get(id) as FeedbackRow | undefined;
    if (!row) return undefined;
    const attachments = statement(this.db, `SELECT id, filename, mime_type, size_bytes, sha256
      FROM feedback_attachments WHERE feedback_id = ? ORDER BY rowid`).all(id) as AttachmentMeta[];
    return { ...row, attachments };
  }

  attachment(id: string): (AttachmentMeta & { data: Buffer }) | undefined {
    return statement(this.db, "SELECT id, filename, mime_type, size_bytes, sha256, data FROM feedback_attachments WHERE id = ?")
      .get(id) as (AttachmentMeta & { data: Buffer }) | undefined;
  }
}
