import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CalendarEditFlow, CalendarEditResponse } from "../calendar/edit-flow.js";
import { isMissingAccess } from "../calendar/edit-flow.js";
import { EVENT_URI } from "../calendar/uri.js";
import type { CallContext } from "../core.js";
import { ACCOUNT_ID } from "../messages/email/uri.js";
import { calendarNotConnectedError } from "./calendar.js";
import { pendingObject } from "./pending.js";
import { toolReply } from "./reply.js";
import { shared } from "./tools.js";

const PENDING = "If the result has 'pending', follow its message, then call check_request. approve_request cannot approve this change. ";
const LIMITS = "Warden refuses events that repeat, events with attachments, and special events such as out of office, focus time, working locations and birthdays. " +
  "If the event changes before Warden writes, Warden makes no change, and you must submit a new request. " +
  "The answer holds no details of the event. If Warden does not know the result, do not submit the change again: tell the owner. ";

export const calendarEditOutput = {
  status: z.enum(["ok", "not_available", "clarify", "resolver_unavailable"]),
  source: z.literal("gcal"),
  account: z.string().nullable(),
  event_uri: z.string().nullable(),
  changed: z.boolean(),
  pending: pendingObject.nullable(),
  message: z.string().nullable(),
};

const common = {
  event: z.string().regex(EVENT_URI, { message: "Use an event uri, such as gcal:event:<calendar>:<event>." }).describe("The event uri from gcal_list_events."),
  account: z.string().regex(ACCOUNT_ID).optional().describe("The Google account name, such as work. Needed when several accounts are connected."),
  purpose: z.string().trim().min(1).max(2000).describe("The task you work on."),
  task_id: z.string().max(200).optional().describe("Your task id, if you have one."),
};
const notify = z.boolean().default(true).describe("Ask Google to notify the guests about it. Google decides who gets an email. Default true. With false, Warden does not ask Google.");
const guests = (what: string) => z.array(z.string().trim().min(3).max(254)).max(50).optional().describe(what);
const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const reply = (r: CalendarEditResponse) => isMissingAccess(r) && r.message ? calendarNotConnectedError(r.message) : toolReply(r);

/** The tools are always listed, together with gcal_create_event. A call without the Calendar write scope returns the reason. */
export function registerCalendarEditTools(server: McpServer, flow: CalendarEditFlow, context: (extra: { signal: AbortSignal; requestId: string | number }) => CallContext | Promise<CallContext>): RegisteredTool[] {
  const outputSchema = () => shared("calendarEditOutput", () => calendarEditOutput);
  return [
    server.registerTool("gcal_update_event", {
      description: "Change one event that the owner organizes. Give only the fields that change. The owner sees each field before and after the change. " +
        "The owner approves each change, unless the event has no guests before and after it and the owner made a rule for this calendar. " + LIMITS + PENDING,
      inputSchema: shared("gcal_update_event.in", () => ({ ...common,
        title: z.string().trim().min(1).max(300).optional(),
        start: z.string().trim().min(1).max(40).optional().describe("ISO 8601 with a time zone, or YYYY-MM-DD for an all-day event. Give start and end together."),
        end: z.string().trim().min(1).max(40).optional().describe("ISO 8601 with a time zone, or the last day (YYYY-MM-DD) of an all-day event."),
        time_zone: z.string().trim().min(1).max(64).optional().describe("IANA time zone for start and end, such as Europe/Lisbon. Default: the time zone of the event."),
        description: z.string().max(8000).optional().describe("The whole new description. An empty text removes it."),
        location: z.string().max(500).optional().describe("The new location. An empty text removes it."),
        add_attendees: guests("Email addresses of new guests."),
        remove_attendees: guests("Email addresses of guests to remove."),
        notify_guests: notify })),
      outputSchema: outputSchema(), annotations,
    }, async (args, extra) => reply(await flow.updateEvent(await context(extra), args))),
    server.registerTool("gcal_delete_event", {
      description: "Delete one event that the owner organizes. The owner approves each deletion. No rule can allow it. " + LIMITS + PENDING,
      inputSchema: shared("gcal_delete_event.in", () => ({ ...common, notify_guests: notify })),
      outputSchema: outputSchema(), annotations,
    }, async (args, extra) => reply(await flow.deleteEvent(await context(extra), args))),
    server.registerTool("gcal_respond_event", {
      description: "Answer an invitation in the owner's primary calendar for the owner. Warden asks Google to notify all guests, and Google decides who gets an email. " +
        "The organizer can see the answer. The other guests can see it too, unless the event has more than 200 guests. The owner approves each answer. No rule can allow it. " + LIMITS + PENDING,
      inputSchema: shared("gcal_respond_event.in", () => ({ ...common, response: z.enum(["accepted", "declined", "tentative"]).describe("accepted is yes, declined is no, tentative is maybe.") })),
      outputSchema: outputSchema(), annotations,
    }, async (args, extra) => reply(await flow.respondEvent(await context(extra), args))),
  ];
}
