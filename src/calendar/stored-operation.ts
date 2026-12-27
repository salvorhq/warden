/**
 * The complete check of a stored Calendar operation. The owner approves the summary and the public arguments, and the call
 * later runs `call`. So a stored operation counts only when its tool, its call, its arguments and its texts fit each other.
 */
import { createHash } from "node:crypto";
import { canonicalJson, type AuditArgs } from "../audit.js";
import { intWithin, textWithin } from "../application/context.js";
import { ACCOUNT_ID } from "../google/account-id.js";
import { hasKeys, hasOneItem, isRecord, isStoredTime, type StoredFacts } from "../messages/stored-operation.js";
import { CALENDAR_REQUEST_ITEM, type CalendarCall, type CalendarOperation, type NewEvent } from "../messages/types.js";
import { EVENT_ID, eventUri } from "./uri.js";

const sha256 = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const timeOf = (at: NewEvent["start"]): string => "dateTime" in at ? at.dateTime : at.date;

/** The public arguments of a call on one calendar. The audit holds a hash of a new event, not its title, text, place or guests. */
export function calendarArgsOf(call: Exclude<CalendarCall, { kind: "calendars" }>, calendar: string, account: string): AuditArgs {
  switch (call.kind) {
    case "events": return { calendar, account, time_min: call.timeMin, time_max: call.timeMax, query: call.query, limit: call.limit };
    case "event": return { calendar, account, event: eventUri(calendar, call.eventId) };
    case "create": {
      const { event } = call;
      return { calendar, account, event: eventUri(calendar, event.id), all_day: !("dateTime" in event.start), start: timeOf(event.start), end: timeOf(event.end),
        attendee_count: event.attendees.length, attachment_count: event.attachments.length, send_invitations: event.sendUpdates, content_sha256: sha256({ ...event, id: undefined }) };
    }
  }
}
/** The need of a call for the purpose check. */
export function calendarNeedOf(call: CalendarCall): string {
  switch (call.kind) {
    case "calendars": return "the list of the owner's calendars";
    case "events": return `the owner's calendar events from ${call.timeMin} to ${call.timeMax}${call.query ? ` that match "${call.query}"` : ""}`;
    case "event": return "one event in the owner's calendar";
    case "create": return "create one event in the owner's calendar";
  }
}

const TOOLS = Object.freeze({
  calendars: Object.freeze({ tool: "gcal_list_calendars", op: "search" }), events: Object.freeze({ tool: "gcal_list_events", op: "search" }),
  event: Object.freeze({ tool: "gcal_get_event", op: "read" }), create: Object.freeze({ tool: "gcal_create_event", op: "create" }),
});
const isText = (value: unknown): value is string => typeof value === "string";
const textOrNull = (value: unknown): boolean => value === null || isText(value);

function isMoment(value: unknown): value is NewEvent["start"] {
  if (!isRecord(value)) return false;
  return "date" in value ? hasKeys(value, ["date"]) && isText(value.date) : hasKeys(value, ["dateTime"], ["timeZone"]) && isText(value.dateTime) && (value.timeZone === undefined || isText(value.timeZone));
}
function isEvent(value: unknown): value is NewEvent {
  return isRecord(value) && hasKeys(value, ["id", "title", "description", "location", "start", "end", "attendees", "sendUpdates", "attachments"]) &&
    isText(value.id) && EVENT_ID.test(value.id) && isText(value.title) && textOrNull(value.description) && textOrNull(value.location) && isMoment(value.start) && isMoment(value.end) &&
    "date" in value.start === "date" in value.end && Date.parse(timeOf(value.start)) < Date.parse(timeOf(value.end)) && typeof value.sendUpdates === "boolean" &&
    Array.isArray(value.attendees) && value.attendees.every(isText) &&
    Array.isArray(value.attachments) && value.attachments.every((file) => isRecord(file) && hasKeys(file, ["fileUrl", "title", "mimeType"]) && isText(file.fileUrl) && isText(file.title) && textOrNull(file.mimeType));
}
function isCall(value: unknown): value is CalendarCall {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case "calendars": return hasKeys(value, ["kind"]);
    case "events": return hasKeys(value, ["kind", "timeMin", "timeMax", "query", "limit"]) && isStoredTime(value.timeMin) && isStoredTime(value.timeMax) && Date.parse(value.timeMin) < Date.parse(value.timeMax) &&
      (value.query === null || textWithin(value.query, 200)) && intWithin(value.limit, 250);
    case "event": return hasKeys(value, ["kind", "eventId"]) && isText(value.eventId) && EVENT_ID.test(value.eventId);
    case "create": return hasKeys(value, ["kind", "event"]) && isEvent(value.event);
    default: return false;
  }
}

/** The flow also checks the summary and the ID of a new event, because they need the account and the agent. */
export function isStoredCalendarOperation(value: unknown, request?: StoredFacts): value is CalendarOperation {
  if (!isRecord(value) || value.version !== 2 || value.source !== "gcal" ||
    !hasKeys(value, ["version", "source", "op", "tool", "account", "calendar", "calendarName", "call", "publicArgs", "summary", "need", "purposeFit"], ["format", "event_agent"])) return false;
  const { account, call, calendar, publicArgs: args, purposeFit: fit } = value;
  if (!isRecord(account) || !hasKeys(account, ["id", "address", "created_at"], ["generation"]) || !isText(account.id) || !ACCOUNT_ID.test(account.id) || !isText(account.address) ||
    !isText(account.created_at) || !(account.generation === undefined || isText(account.generation))) return false;
  if (!isCall(call) || value.op !== TOOLS[call.kind].op || value.tool !== TOOLS[call.kind].tool || value.need !== calendarNeedOf(call) || !isText(value.summary) || !textOrNull(value.calendarName) ||
    !(fit === null || (typeof fit === "number" && fit >= 0 && fit <= 1)) || !isRecord(args) || !hasOneItem(request, CALENDAR_REQUEST_ITEM)) return false;
  if (value.event_agent !== undefined && (call.kind !== "create" || !isText(value.event_agent))) return false;
  if (call.kind === "calendars") return calendar === null && hasKeys(args, ["account"]) && (args.account === null || args.account === account.id);
  // Google gives the ID of the primary calendar. It can have a character that CALENDAR_ID does not allow, such as an apostrophe.
  return isText(calendar) && calendar !== "" && canonicalJson(args) === canonicalJson(calendarArgsOf(call, calendar, account.id));
}
