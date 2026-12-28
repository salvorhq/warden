/**
 * What stays of a Calendar write request after it finishes (self-hosted). The stored request holds the whole event, because the
 * approval and the write need it. A finished request needs only the facts that the audit log holds too: IDs, counts, the names of the
 * changed fields and a hash. With them, check_request can still give the first result, and no write runs a second time.
 */
import { z } from "zod";
import { canonicalJson, type AuditArgs } from "../audit.js";
import type { FinishedRequestCleaner, PendingPayload } from "../pending.js";

const WORDS = Object.freeze({
  gcal_create_event: "Add an event to Google Calendar.", gcal_update_event: "Change an event in Google Calendar.",
  gcal_delete_event: "Delete an event from Google Calendar.", gcal_respond_event: "Answer an event invitation in Google Calendar.",
});
type WriteTool = keyof typeof WORDS;
const CLEARED = "Warden removed the event details, because this request is finished.";

/** The only arguments that stay. A title, a text, a place, a time, a person or a file name is never one of them. */
const args = z.strictObject({
  calendar: z.string(), account: z.string(), event: z.string(), attendee_count: z.number(), attachment_count: z.number().optional(),
  fields: z.string().optional(), response: z.string().optional(), notify_guests: z.boolean().optional(), send_invitations: z.boolean().optional(), content_sha256: z.string(),
});
const finished = z.strictObject({
  finished: z.literal(1), tool: z.enum(["gcal_create_event", "gcal_update_event", "gcal_delete_event", "gcal_respond_event"]), op: z.enum(["create", "update", "delete"]), args,
  /** The result of the purpose check, so the audit entry of a retry states the same decision. */
  purposeFit: z.number().min(0).max(1).nullable(),
});
export type FinishedWrite = z.infer<typeof finished>;
export const isFinishedWrite = (value: unknown): value is FinishedWrite => finished.safeParse(value).success;

interface Write { tool: string; op: string; publicArgs: AuditArgs; purposeFit: number | null }
/** The arguments of a write without the time of the event. The audit log of self-hosted Warden gets these. */
export function auditArgsOf(publicArgs: AuditArgs): AuditArgs {
  const { start: _start, end: _end, all_day: _allDay, ...rest } = publicArgs;
  return rest;
}
/** null: the stored value is damaged, so nothing of it stays. */
function finishedOf(op: Partial<Write>): FinishedWrite | null {
  const parsed = finished.safeParse({ finished: 1, tool: op.tool, op: op.op, args: auditArgsOf(op.publicArgs ?? {}), purposeFit: op.purposeFit });
  return parsed.success ? parsed.data : null;
}
/** True when `stored` is what stays of exactly this write. The hash in the arguments binds the content. */
export const isFinishedFormOf = (stored: unknown, op: Write): boolean =>
  isFinishedWrite(stored) && canonicalJson(stored) === canonicalJson(finishedOf(op));

/** The write tool of a stored Calendar request. undefined: a read, or a request of another connector. */
function writeToolOf({ connector, payload }: PendingPayload): WriteTool | "unknown" | undefined {
  const op = (payload !== null && typeof payload === "object" ? payload : {}) as { source?: unknown; tool?: unknown; op?: unknown };
  const tool = typeof op.tool === "string" && Object.hasOwn(WORDS, op.tool) ? op.tool as WriteTool : undefined;
  if (connector === "gcal_edit") return tool ?? "unknown";
  // A row from before the envelope names no connector.
  if (connector !== "gcal" && !(connector === null && op.source === "gcal")) return undefined;
  return tool ?? (op.op === "create" ? "unknown" : undefined);
}

/** The Calendar part of PendingStore: which requests it clears, and what it writes in their place. */
export const calendarWriteCleaner: FinishedRequestCleaner = {
  applies: (stored) => writeToolOf(stored) !== undefined && stored.payload !== null && !isFinishedWrite(stored.payload),
  clear: (stored) => {
    const tool = writeToolOf(stored)!;
    return { question: `${tool === "unknown" ? "Change Google Calendar." : WORDS[tool]} ${CLEARED}`,
      payload: { connector: stored.connector ?? "gcal", version: stored.version ?? 2, payload: finishedOf(stored.payload as Partial<Write>) } };
  },
};
