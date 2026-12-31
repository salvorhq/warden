/** The wiring of gcal_update_event, gcal_delete_event and gcal_respond_event. Self-hosted Warden always gives it. The hosted service gives it only while the owner has writes on. */
import { CalendarEditApi } from "../calendar/edit-api.js";
import { CalendarEditFlow } from "../calendar/edit-flow.js";
import { CalendarEditPolicy } from "../calendar/edit-policy.js";
import { registerCalendarEditTools } from "../mcp/calendar-edit.js";
import type { CalendarEditPort } from "../ports/calendar-edit.js";

/** `fetchImpl`: the one transport of these tools. */
export const localCalendarEdit = (fetchImpl: typeof fetch): CalendarEditPort => ({ accounts, tokens, rules, labels, config, lifecycle, calendar }) => {
  const flow = new CalendarEditFlow({ accounts, config, lifecycle, calendar, policy: new CalendarEditPolicy(rules, labels, config.thresholds.purpose_fit_min),
    apiFor: (a) => new CalendarEditApi({ base: config.email.google.calendar_api, account: a.id, fetchImpl,
      bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) }) });
  return { flow, registerTools: (server, context) => registerCalendarEditTools(server, flow, context) };
};
