import { ChatApprover } from "../../src/approvals/chat.js";
import type { CalendarEditResponse } from "../../src/calendar/edit-flow.js";
import type { RawEvent } from "../../src/calendar/edit-api.js";
import type { EditTool } from "../../src/calendar/edit-event.js";
import type { RuleOperation } from "../../src/messages/types.js";
import { GMAIL_READONLY } from "../../src/google/oauth.js";
import { FakeApprover, makeApp } from "../helpers.js";

export const READ = "https://www.googleapis.com/auth/calendar.readonly";
export const WRITE = "https://www.googleapis.com/auth/calendar.events";
export const ME = "alex@salvor.example";
export const FAMILY = "family123@group.calendar.google.com";
const json = (status: number, body: unknown = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status });

/** Fictional events, as Google gives them. No real person, place or address. */
const event = (id: string, more: Record<string, unknown> = {}): RawEvent => ({
  id, status: "confirmed", eventType: "default", summary: "Dentist", description: "Bring the card", location: "Room 1, Sample Street",
  start: { dateTime: "2026-10-16T10:00:00+01:00", timeZone: "Europe/Lisbon" }, end: { dateTime: "2026-10-16T11:30:00+01:00", timeZone: "Europe/Lisbon" },
  organizer: { email: ME, self: true }, reminders: { useDefault: true }, ...more });
const sam = { email: "sam@partner.example", displayName: "Sam Example", responseStatus: "accepted", comment: "I bring cake" };
const me = { email: ME, self: true, responseStatus: "needsAction" };

/** A Google Calendar behind `fetch`. Each change gives an event a new ETag, and a write with an old ETag gets HTTP 412. */
export class FakeGoogle {
  calls: Array<{ method: string; path: string; token: string; ifMatch: string | null; sendUpdates: string | null; body: Record<string, unknown> | null; redirect: string | undefined }> = [];
  /** The answers to the next reads of an event and to the next writes. A function runs in place of the request. undefined: the usual answer. */
  nextRead: Array<(() => Response | Promise<Response>) | undefined> = [];
  nextWrite: Array<(() => Response | Promise<Response>) | undefined> = [];
  /** Runs before the answer to each read of an event. `n` counts these reads from 1. */
  onRead: (n: number) => void = () => undefined;
  private reads = 0;
  private version = 1;
  readonly events = new Map<string, RawEvent>();
  calendars = [
    { id: ME, summary: "Work", primary: true, accessRole: "owner", timeZone: "Europe/Lisbon" },
    { id: FAMILY, summary: "Family", accessRole: "writer", timeZone: "Europe/Lisbon" },
    { id: "holidays@group.v.calendar.google.com", summary: "Holidays", accessRole: "reader", timeZone: "UTC" },
  ];
  constructor() {
    this.put(ME, event("solo"));
    this.put(ME, event("team", { summary: "Planning", attendees: [me, sam], hangoutLink: "https://meet.example/abc", conferenceData: { conferenceId: "abc" } }));
    this.put(ME, event("invite", { summary: "Board dinner", organizer: { email: "boss@corp.example", displayName: "Bo Boss" }, attendees: [{ email: "boss@corp.example", organizer: true, responseStatus: "accepted" }, me, sam] }));
    this.put(FAMILY, event("play", { summary: "School play", organizer: { email: FAMILY, self: true } }));
  }
  private key(calendar: string, id: string) { return `${calendar}/${id}`; }
  put(calendar: string, e: RawEvent): void { this.events.set(this.key(calendar, e.id), { ...e, etag: `"v${this.version++}"` }); }
  get(id: string, calendar = ME): RawEvent | undefined { return this.events.get(this.key(calendar, id)); }
  /** Somebody else changes the event. */
  change(id: string, fields: Record<string, unknown>, calendar = ME): void { this.put(calendar, { ...this.get(id, calendar)!, ...fields }); }
  get writes() { return this.calls.filter((c) => c.method !== "GET"); }
  get eventReads() { return this.calls.filter((c) => c.method === "GET" && c.path.includes("/events/")); }

  fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const headers = new Headers(init.headers);
    const method = init.method ?? "GET";
    this.calls.push({ method, path: url.pathname, token: (headers.get("authorization") ?? "").replace("Bearer ", ""), ifMatch: headers.get("if-match"), sendUpdates: url.searchParams.get("sendUpdates"),
      body: typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null, redirect: init.redirect });
    if (url.pathname.endsWith("/calendarList")) return json(200, { items: this.calendars });
    const match = /\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(url.pathname);
    if (!match) return json(404);
    const [calendar, id] = [decodeURIComponent(match[1]!), decodeURIComponent(match[2]!)];
    if (method === "GET") {
      this.onRead(++this.reads);
      const given = this.nextRead.shift();
      if (given) return given();
      const found = this.get(id, calendar);
      return found ? json(200, found) : json(404);
    }
    const given = this.nextWrite.shift();
    if (given) return given();
    const found = this.get(id, calendar);
    if (!found) return json(404);
    if (headers.get("if-match") !== found.etag) return json(412);
    if (method === "DELETE") { this.put(calendar, { ...found, status: "cancelled" }); return json(204); }
    const body = this.calls.at(-1)!.body!;
    const next: RawEvent = { ...found, ...body };
    // null in a PATCH removes the field, so no answer has a null in a time.
    for (const side of ["start", "end"] as const) next[side] = Object.fromEntries(Object.entries({ ...found[side] as object, ...body[side] as object | undefined }).filter(([, v]) => v !== null));
    if (body.attendeesOmitted) {
      const [own] = body.attendees as Array<{ email: string }>;
      next.attendees = (found.attendees as Array<{ email: string }>).map((a) => a.email === own!.email ? { ...a, ...own } : a);
      delete next.attendeesOmitted;
    }
    this.put(calendar, next);
    return json(200, this.get(id, calendar));
  };
}
export const status = (code: number, reason?: string) => () => json(code, reason ? { error: { errors: [{ reason }] } } : {});

export const P = { purpose: "Move the fictional dentist visit" };
export const uri = (id: string, calendar = ME) => `gcal:event:${calendar}:${id}`;

export function setup(o: { scope?: string; chat?: boolean; approvalMode?: "owner" | "client"; accounts?: string[] } = {}) {
  const google = new FakeGoogle();
  const clock = { now: new Date("2026-10-15T12:00:00Z") };
  const app = makeApp({}, () => clock.now, { googleFetch: google.fetch });
  for (const id of o.accounts ?? ["work"]) {
    app.emailAccounts.add(id, id === "work" ? ME : `${id}@salvor.example`, "api");
    app.emailAccounts.setStatus(id, "ok");
    app.googleTokens.save(id, { access_token: `at-${id}`, refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000 * 3650, scope: `${GMAIL_READONLY} ${o.scope ?? `${READ} ${WRITE}`}` });
  }
  // The token store refreshes at Google. A test gives a new token without that request.
  let refreshed = 0;
  app.googleTokens.invalidate = (async (id: string) => {
    const saved = app.googleTokens.load(id)!;
    app.googleTokens.save(id, { ...saved, access_token: `at-${id}-${++refreshed}` });
  }) as typeof app.googleTokens.invalidate;
  const { agent } = app.agents.add("claude-code", { approvalMode: o.approvalMode ?? (o.chat ? "client" : "owner"), chatApproval: o.chat });
  const ctx = (approver: FakeApprover | ChatApprover = new FakeApprover("elicitation")) => ({ agent: app.agents.get(agent.id)!, approver });
  const edit = app.calendarEdit!.flow;
  const rule = (resource: string, decision: "allow" | "ask" | "deny", op: RuleOperation = "*", who = "claude-code") => app.rules.setOwnerRule(who, resource, decision, op);
  const audits = () => app.audit.tail(200).map((row) => row.entry);
  const check = (id: string, approver?: FakeApprover) => app.warden.checkRequest(ctx(approver), id) as unknown as Promise<CalendarEditResponse>;
  const idOf = (r: CalendarEditResponse) => r.pending!.request_id;
  /** The owner approves in Warden, then the agent calls check_request. */
  const approve = async (r: CalendarEditResponse) => { app.owner.decide(idOf(r), "allow_once"); return check(idOf(r)); };
  const state = (id: string) => app.pending.get(id)!.items[0]!.state;
  const question = (r: CalendarEditResponse) => app.owner.show(idOf(r)).question!;
  /** The state of the one write command in the store. */
  const execution = () => app.db.prepare("SELECT state FROM write_executions ORDER BY rowid").all().map((r) => (r as { state: string }).state);
  return { app, google, clock, ctx, edit, rule, audits, check, approve, state, question, execution, idOf };
}
export type Setup = ReturnType<typeof setup>;

/** One call of each tool, on an event that the tool can change. */
export const CALLS: Record<EditTool, { event: string; run: (s: Setup, approver?: FakeApprover | ChatApprover, event?: string) => Promise<CalendarEditResponse> }> = {
  gcal_update_event: { event: "team", run: (s, a, e = "team") => s.edit.updateEvent(s.ctx(a), { event: uri(e), title: "New title", ...P }) },
  gcal_delete_event: { event: "team", run: (s, a, e = "team") => s.edit.deleteEvent(s.ctx(a), { event: uri(e), ...P }) },
  gcal_respond_event: { event: "invite", run: (s, a, e = "invite") => s.edit.respondEvent(s.ctx(a), { event: uri(e), response: "accepted", ...P }) },
};
export const TOOLS = Object.keys(CALLS) as EditTool[];
