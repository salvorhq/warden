/**
 * The Google API classes for a hosted caller (review round 2, finding 9). The classes keep an optional fetchImpl for
 * self-hosted Warden, where the global fetch is the default. A hosted caller builds them only through these
 * factories, which refuse to build without the injected transport, so no silent default is reachable from the hosted
 * entry. The context itself passes options.googleFetch, which the hosted profile requires.
 */
import { GoogleCalendarApi, type CalendarApi } from "../calendar/api.js";
import { CalendarMcpApi } from "../calendar/mcp-api.js";
import { GoogleDriveApi, type DriveApi } from "../drive/api.js";
import { DriveMcpApi } from "../drive/mcp-api.js";
import type { GoogleMcpOptions } from "./mcp-read.js";
import type { GmailAdapter } from "../messages/email/adapter.js";
import { GmailApiAdapter } from "../messages/email/gmail-api.js";

type WithTransport<T> = Omit<T, "fetchImpl"> & { fetchImpl: typeof fetch };

function transportOf(o: { fetchImpl?: unknown } | undefined, name: string): typeof fetch {
  if (!o || typeof o.fetchImpl !== "function") throw new Error(`${name} needs fetchImpl, the one hosted transport for Google requests.`);
  return o.fetchImpl as typeof fetch;
}

export function hostedCalendarApi(o: WithTransport<ConstructorParameters<typeof GoogleCalendarApi>[0]>): CalendarApi {
  return new GoogleCalendarApi({ ...o, fetchImpl: transportOf(o, "hostedCalendarApi") });
}
export function hostedDriveApi(o: WithTransport<ConstructorParameters<typeof GoogleDriveApi>[0]>): DriveApi {
  return new GoogleDriveApi({ ...o, fetchImpl: transportOf(o, "hostedDriveApi") });
}
export function hostedGmailAdapter(o: WithTransport<ConstructorParameters<typeof GmailApiAdapter>[0]>): GmailAdapter {
  return new GmailApiAdapter({ ...o, fetchImpl: transportOf(o, "hostedGmailAdapter") });
}
/** Warden Cloud reads Google Calendar and Google Drive through these two (Google's Workspace MCP servers). Every write throws. */
export function hostedCalendarMcpApi(o: GoogleMcpOptions): CalendarApi {
  return new CalendarMcpApi({ ...o, fetchImpl: transportOf(o, "hostedCalendarMcpApi") });
}
export function hostedDriveMcpApi(o: GoogleMcpOptions): DriveApi {
  return new DriveMcpApi({ ...o, fetchImpl: transportOf(o, "hostedDriveMcpApi") });
}
