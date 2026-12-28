import { describe, expect, it, vi } from "vitest";
import { Call } from "../src/application/lifecycle.js";
import { ChatApprover } from "../src/approvals/chat.js";
import { calendarPromptText } from "../src/approvals/elicitation.js";
import { argsOf, isStoredEdit, type EditOperation } from "../src/calendar/edit-event.js";
import { EVENT_CHANGED, EVENT_UNAVAILABLE } from "../src/calendar/edit-flow.js";
import { FakeApprover } from "./helpers.js";
import { CALLS, FAMILY, ME, P, READ, setup, status, TOOLS, uri } from "./helpers/fake-calendar-edit.js";

const allow = () => new FakeApprover("elicitation", (p) => ({ kind: "answered", answers: { [p.items[0]!.uri]: "allow_once" } }));
const lines = (text: string) => Object.fromEntries(text.split("\n").slice(1).map((l) => [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)]));

describe("the write of each tool", () => {
  it.each(TOOLS)("%s waits for the owner, writes one time, and gives no event content to the agent", async (tool) => {
    const s = setup();
    const { event, run } = CALLS[tool];
    const etag = s.google.get(event)!.etag;
    const first = await run(s);
    expect(first).toMatchObject({ status: "ok", source: "gcal", account: "work", event_uri: uri(event), changed: false });
    expect(s.google.writes).toHaveLength(0);
    expect(JSON.stringify(first)).not.toMatch(/Planning|Board dinner|sam@|boss@|Room 1|Bring/);
    const done = await s.approve(first);
    expect(done).toMatchObject({ status: "ok", changed: true, pending: null, event_uri: uri(event) });
    expect(JSON.stringify(done)).not.toMatch(/Planning|Board dinner|sam@|boss@|Room 1|Bring/);
    expect(s.google.writes).toHaveLength(1);
    expect(s.google.writes[0]).toMatchObject({ method: tool === "gcal_delete_event" ? "DELETE" : "PATCH", ifMatch: etag, redirect: "error" });
    // The read of the event is the request right before the write.
    expect(s.google.calls.at(-2)).toMatchObject({ method: "GET", token: s.google.calls.at(-1)!.token });
    expect(s.execution()).toEqual(["succeeded"]);
    // A retry reads the first result.
    expect(await s.check(s.idOf(first))).toMatchObject({ changed: false, message: expect.stringContaining("already") });
    expect(s.google.writes).toHaveLength(1);
    expect(s.app.audit.verify().ok).toBe(true);
  });

  it("sends only the approved fields, and keeps the other guests as Google gave them", async () => {
    const s = setup();
    const r = await s.edit.updateEvent(s.ctx(), { event: uri("team"), location: "", start: "2026-10-17", end: "2026-10-18", add_attendees: ["Kim@Partner.example"], notify_guests: true, ...P });
    await s.approve(r);
    expect(s.google.writes[0]).toMatchObject({ sendUpdates: "all" });
    expect(s.google.writes[0]!.body).toEqual({ location: "", start: { date: "2026-10-17", dateTime: null, timeZone: null }, end: { date: "2026-10-19", dateTime: null, timeZone: null },
      attendees: [{ email: ME, self: true, responseStatus: "needsAction" }, { email: "sam@partner.example", displayName: "Sam Example", responseStatus: "accepted", comment: "I bring cake" }, { email: "kim@partner.example" }] });
    // The meeting link stays.
    expect(s.google.get("team")).toMatchObject({ hangoutLink: "https://meet.example/abc", conferenceData: { conferenceId: "abc" } });
  });
  it("answers an invitation for the owner only, and Google tells the organizer", async () => {
    const s = setup();
    await s.approve(await s.edit.respondEvent(s.ctx(), { event: uri("invite"), response: "tentative", ...P }));
    expect(s.google.writes[0]).toMatchObject({ sendUpdates: "all", body: { attendeesOmitted: true, attendees: [{ email: ME, responseStatus: "tentative" }] } });
    expect(s.google.get("invite")!.attendees).toHaveLength(3);
  });
  it("asks Google to notify the guests, unless the agent says false", async () => {
    for (const [notify_guests, sendUpdates] of [[undefined, "all"], [true, "all"], [false, "none"]] as const) {
      const s = setup();
      await s.approve(await s.edit.deleteEvent(s.ctx(), { event: uri("team"), notify_guests, ...P }));
      expect(s.google.writes[0]).toMatchObject({ method: "DELETE", sendUpdates, body: null });
    }
  });
  it.each([[undefined, true, "all"], [true, true, "all"], [false, false, "none"]] as const)("notify_guests %s: the request, its hash and the write all have the same value", async (notify_guests, stored, sendUpdates) => {
    for (const tool of ["gcal_update_event", "gcal_delete_event"] as const) {
      const s = setup();
      const input = { event: uri("team"), notify_guests, ...P };
      const r = await (tool === "gcal_delete_event" ? s.edit.deleteEvent(s.ctx(), input) : s.edit.updateEvent(s.ctx(), { ...input, title: "New title" }));
      const row = s.app.db.prepare("SELECT operation FROM pending_requests WHERE id = ?");
      const { payload } = JSON.parse((row.get(s.idOf(r)) as { operation: string }).operation) as { payload: EditOperation };
      expect(payload.change).toMatchObject({ notify: stored });
      expect(payload.publicArgs).toMatchObject({ notify_guests: stored });
      // The hash covers the value, so another value does not fit the request.
      const other = { ...payload, change: { ...payload.change, notify: !stored } as EditOperation["change"] };
      expect(argsOf(other).content_sha256).not.toBe(payload.publicArgs.content_sha256);
      expect(isStoredEdit({ ...other, publicArgs: { ...payload.publicArgs, notify_guests: !stored } })).toBe(false);
      await s.approve(r);
      expect(s.google.writes[0]!.sendUpdates).toBe(sendUpdates);
    }
  });
  it("keeps the time zone of the event for a new time", async () => {
    const s = setup();
    await s.approve(await s.edit.updateEvent(s.ctx(), { event: uri("solo"), start: "2026-10-16T14:00:00Z", end: "2026-10-16T15:00:00Z", ...P }));
    expect(s.google.writes[0]!.body).toEqual({ start: { date: null, dateTime: "2026-10-16T14:00:00Z", timeZone: "Europe/Lisbon" }, end: { date: null, dateTime: "2026-10-16T15:00:00Z", timeZone: "Europe/Lisbon" } });
  });
});

describe("who can approve", () => {
  it.each(TOOLS)("%s: approve_request never approves, but it can deny", async (tool) => {
    const s = setup({ chat: true });
    const r = await CALLS[tool].run(s, new ChatApprover());
    expect(r.pending!.message).not.toContain("approve_request");
    const id = s.idOf(r);
    const said = await s.app.warden.approveRequest(s.ctx(new ChatApprover()), id, "allow_once");
    expect(said).toMatchObject({ status: "ok", changed: false, message: expect.stringContaining("needs the owner's own answer") });
    expect(s.state(id)).toBe("pending");
    // Also with a client that shows forms.
    await s.app.warden.approveRequest(s.ctx(), id, "allow_once");
    expect(s.state(id)).toBe("pending");
    expect(s.google.writes).toHaveLength(0);
    await s.app.warden.approveRequest(s.ctx(new ChatApprover()), id, "deny");
    expect(s.state(id)).toBe("denied");
    expect(s.google.writes).toHaveLength(0);
  });
  it.each(TOOLS)("%s: the owner approves in a form, and the form holds the whole text", async (tool) => {
    const s = setup();
    const approver = allow();
    expect(await CALLS[tool].run(s, approver)).toMatchObject({ changed: true });
    const text = calendarPromptText(approver.prompts[0]!);
    for (const label of ["Calendar: ", "Title", "Time", "Location", "Description", "Guests: ", "Organizer: ", "Repeats: No", "Notifications: "]) expect(text).toContain(`\n${label}`);
  });
  it.each(TOOLS)("%s: the owner denies", async (tool) => {
    const s = setup();
    const r = await CALLS[tool].run(s);
    s.app.owner.decide(s.idOf(r), "deny");
    expect(await s.check(s.idOf(r))).toMatchObject({ status: "not_available", changed: false });
    expect(s.google.writes).toHaveLength(0);
  });
  it("another agent cannot use the request", async () => {
    const s = setup();
    const r = await CALLS.gcal_delete_event.run(s);
    s.app.owner.decide(s.idOf(r), "allow_once");
    const { agent } = s.app.agents.add("other", {});
    expect(await s.app.warden.checkRequest({ agent, approver: allow() }, s.idOf(r))).toMatchObject({ status: "not_available" });
    expect(s.google.writes).toHaveLength(0);
  });
});

describe("the floor: no rule can allow it", () => {
  const everyAllow = (s: ReturnType<typeof setup>, event: string) => {
    for (const who of ["claude-code", "*"]) for (const target of [uri(event), `gcal:calendar:${ME}`, "gcal:*"]) for (const op of ["*", "read", "create", "update", "delete"] as const) s.rule(target, "allow", op, who);
  };
  it.each(TOOLS)("%s on an event with guests asks", async (tool) => {
    const s = setup();
    everyAllow(s, CALLS[tool].event);
    expect((await CALLS[tool].run(s)).pending).not.toBeNull();
    expect(s.google.writes).toHaveLength(0);
  });
  it("a deletion of an event without guests asks", async () => {
    const s = setup();
    everyAllow(s, "solo");
    expect((await CALLS.gcal_delete_event.run(s, undefined, "solo")).pending).not.toBeNull();
  });
  it("an update that adds the first guest asks, and one that removes the last guest asks", async () => {
    const s = setup();
    everyAllow(s, "solo"); everyAllow(s, "team");
    expect((await s.edit.updateEvent(s.ctx(), { event: uri("solo"), add_attendees: ["kim@partner.example"], ...P })).pending).not.toBeNull();
    expect((await s.edit.updateEvent(s.ctx(), { event: uri("team"), remove_attendees: ["sam@partner.example"], ...P })).pending).not.toBeNull();
    expect(s.google.writes).toHaveLength(0);
  });
  it("an update without an effect asks, so its answer tells the agent nothing about the event", async () => {
    const s = setup();
    everyAllow(s, "solo");
    expect((await s.edit.updateEvent(s.ctx(), { event: uri("solo"), title: "Dentist", ...P })).pending).not.toBeNull();
    expect((await s.edit.updateEvent(s.ctx(), { event: uri("solo"), remove_attendees: ["sam@partner.example"], ...P })).pending).not.toBeNull();
  });
});

describe("the one opt-in: update, no guests, one calendar", () => {
  const update = (s: ReturnType<typeof setup>) => s.edit.updateEvent(s.ctx(), { event: uri("solo"), title: "New title", ...P });
  it("runs without a question, with an intent and a result in the audit", async () => {
    const s = setup();
    s.rule(`gcal:calendar:${ME}`, "allow", "update");
    expect(await update(s)).toMatchObject({ status: "ok", changed: true, pending: null });
    expect(s.google.writes).toHaveLength(1);
    const entries = s.audits().filter((e) => e.tool === "gcal_update_event");
    expect(entries.map((e) => e.write?.phase).sort()).toEqual(["intent", "result"]);
    expect(JSON.stringify(entries)).not.toMatch(/New title|Dentist|Room 1/);
    expect(entries.find((e) => e.write?.phase === "result")!.args).toMatchObject({ fields: "title", changed: true, content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
  it.each([["gcal:*", "update"], ["gcal:*", "*"], [`gcal:calendar:${ME}`, "*"], [`gcal:calendar:${ME}`, "read"], [`gcal:calendar:${ME}`, "create"], [`gcal:calendar:${FAMILY}`, "update"]] as const)("an allow on %s for %s does not count", async (resource, op) => {
    const s = setup();
    s.rule(resource, "allow", op);
    expect((await update(s)).pending).not.toBeNull();
  });
  it("asks when an Ask rule on the event comes first", async () => {
    const s = setup();
    s.rule(`gcal:calendar:${ME}`, "allow", "update");
    s.rule(uri("solo"), "ask", "update");
    expect((await update(s)).pending).not.toBeNull();
  });
  it("stops when a guest comes into the event before the write, and when the rule goes away", async () => {
    const s = setup();
    s.rule(`gcal:calendar:${ME}`, "allow", "update");
    s.google.onRead = (n) => { if (n === 2) s.google.change("solo", { attendees: [{ email: "sam@partner.example" }] }); };
    expect(await update(s)).toMatchObject({ status: "not_available", changed: false, message: EVENT_CHANGED });
    const t = setup();
    t.rule(`gcal:calendar:${ME}`, "allow", "update");
    t.google.onRead = (n) => { if (n === 2) t.rule(`gcal:calendar:${ME}`, "ask", "update"); };
    expect(await update(t)).toMatchObject({ status: "not_available", changed: false });
    expect(t.execution()).toEqual(["failed_before_send"]);
    expect([...s.google.writes, ...t.google.writes]).toHaveLength(0);
  });
});

/** Each target that a deny can name, for an event with this organizer and this guest. */
const denied = (event: string, op: "update" | "delete"): Array<[string, "*" | "read" | "update" | "delete"]> => {
  const people = event === "invite" ? ["email://addr/boss@corp.example", "email://domain/corp.example"] : [];
  return [[uri(event), op], [`gcal:calendar:${ME}`, "*"], [`gcal:calendar:${ME}`, "read"], ["gcal:*", op], ["email:work:*", "*"],
    ["email://addr/sam@partner.example", "*"], ["email://domain/partner.example", "read"], ["label:vip", "*"], ...people.map((p): [string, "*"] => [p, "*"])];
};
describe("deny rules win", () => {
  it.each(TOOLS)("%s: before the approval, no request reaches the owner", async (tool) => {
    const op = tool === "gcal_delete_event" ? "delete" : "update";
    for (const [resource, operation] of denied(CALLS[tool].event, op)) for (const who of ["claude-code", "*"]) {
      const s = setup();
      s.app.labels.add("email://addr/sam@partner.example", "vip");
      for (const each of ["*", "update", "delete"] as const) s.rule(`gcal:calendar:${ME}`, "allow", each);
      s.rule(resource, "deny", operation, who);
      const r = await CALLS[tool].run(s, allow());
      expect(r, `${resource} ${operation} ${who}`).toMatchObject({ status: "not_available", changed: false, pending: null, account: null, event_uri: null });
      expect(s.google.writes).toHaveLength(0);
      expect(s.app.owner.list()).toHaveLength(0);
      // The audit names no person.
      expect(JSON.stringify(s.audits().filter((e) => e.tool === tool))).not.toContain("partner.example");
    }
  });
  it("a new guest is denied before the approval", async () => {
    const s = setup();
    s.rule("email://domain/rival.example", "deny");
    expect(await s.edit.updateEvent(s.ctx(allow()), { event: uri("solo"), add_attendees: ["kim@rival.example"], ...P })).toMatchObject({ status: "not_available", pending: null });
    expect(s.app.owner.list()).toHaveLength(0);
  });
  it("a deny on the calendar stops the call before Warden reads the event", async () => {
    const s = setup();
    s.rule(`gcal:calendar:${ME}`, "deny", "update");
    expect(await CALLS.gcal_update_event.run(s)).toMatchObject({ message: EVENT_UNAVAILABLE });
    expect(s.google.eventReads).toHaveLength(0);
  });
  it.each(TOOLS)("%s: a deny after the request defeats the owner's approval", async (tool) => {
    const op = tool === "gcal_delete_event" ? "delete" : "update";
    for (const [resource, operation] of denied(CALLS[tool].event, op)) {
      const s = setup();
      s.app.labels.add("email://addr/sam@partner.example", "vip");
      const id = s.idOf(await CALLS[tool].run(s));
      s.rule(resource, "deny", operation);
      s.app.owner.decide(id, "allow_once");
      expect(s.state(id)).toBe("denied");
      expect(await s.check(id, allow())).toMatchObject({ changed: false });
      expect(s.google.writes, resource).toHaveLength(0);
    }
  });
  it.each(TOOLS)("%s: a deny after the approval stops the write", async (tool) => {
    const s = setup();
    const id = s.idOf(await CALLS[tool].run(s));
    s.app.owner.decide(id, "allow_once");
    s.rule("email://addr/sam@partner.example", "deny");
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false });
    expect(s.state(id)).toBe("denied");
    expect(s.google.writes).toHaveLength(0);
  });
  it.each(TOOLS)("%s: a deny during the last read stops the write", async (tool) => {
    const s = setup();
    const id = s.idOf(await CALLS[tool].run(s));
    s.app.owner.decide(id, "allow_once");
    s.google.onRead = () => { s.rule("email://addr/sam@partner.example", "deny"); };
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false });
    expect(s.state(id)).toBe("denied");
    expect(s.execution()).toEqual(["failed_before_send"]);
    expect(s.google.writes).toHaveLength(0);
  });
  it.each(TOOLS)("%s: check_request does not show a form again after a deny", async (tool) => {
    const s = setup();
    const id = s.idOf(await CALLS[tool].run(s));
    s.rule("email://addr/sam@partner.example", "deny");
    const approver = allow();
    expect(await s.check(id, approver)).toMatchObject({ status: "not_available", changed: false });
    expect(approver.prompts).toHaveLength(0);
    expect(s.state(id)).toBe("denied");
  });
});

describe("the event must be the approved one", () => {
  const changes: Array<[string, Record<string, unknown>]> = [
    ["the title", { summary: "Other" }], ["the time", { start: { dateTime: "2026-10-16T09:00:00+01:00", timeZone: "Europe/Lisbon" } }], ["the place", { location: "Elsewhere" }], ["a guest", { attendees: [{ email: ME, self: true, responseStatus: "needsAction" }] }],
    ["only the version", {}], ["a repeat rule", { recurrence: ["RRULE:FREQ=DAILY"] }], ["the type", { eventType: "focusTime" }], ["a file", { attachments: [{ fileUrl: "https://drive.google.com/x" }] }], ["a deletion", { status: "cancelled" }],
  ];
  it.each(TOOLS)("%s: a change after the approval stops the write and ends the approval", async (tool) => {
    for (const [what, fields] of changes) {
      const s = setup();
      const id = s.idOf(await CALLS[tool].run(s));
      s.app.owner.decide(id, "allow_once");
      s.google.change(CALLS[tool].event, fields);
      expect(await s.check(id), what).toMatchObject({ status: "not_available", changed: false, pending: null, message: EVENT_CHANGED });
      expect(s.google.writes, what).toHaveLength(0);
      expect(s.execution()).toEqual(["failed_before_send"]);
      expect(s.state(id)).toBe("denied");
    }
  });
  it.each(TOOLS)("%s: Google refuses a change that comes after the last read (HTTP 412)", async (tool) => {
    const s = setup();
    const id = s.idOf(await CALLS[tool].run(s));
    s.app.owner.decide(id, "allow_once");
    s.google.nextWrite = [() => { s.google.change(CALLS[tool].event, { summary: "Other" }); return status(412)(); }];
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false, message: EVENT_CHANGED });
    expect(s.google.writes).toHaveLength(1);
    expect(s.execution()).toEqual(["failed_before_send"]);
    expect(s.state(id)).toBe("denied");
    expect(s.google.get(CALLS[tool].event)!.summary).toBe("Other");
  });
  it("check_request shows no form for an event that changed", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gcal_delete_event.run(s));
    s.google.change("team", { summary: "Other" });
    const approver = allow();
    expect(await s.check(id, approver)).toMatchObject({ message: EVENT_CHANGED, pending: null });
    expect(approver.prompts).toHaveLength(0);
  });
  it.each(TOOLS)("%s: a change during the purpose check ends the request before the first form", async (tool) => {
    for (const [what, fields] of changes) {
      const s = setup();
      const act = vi.spyOn(Call.prototype, "purpose").mockImplementationOnce(async () => { await Promise.resolve(); s.google.change(CALLS[tool].event, fields); return 1; });
      const approver = allow();
      try { expect(await CALLS[tool].run(s, approver), what).toMatchObject({ status: "not_available", changed: false, pending: null, message: EVENT_CHANGED }); }
      finally { act.mockRestore(); }
      expect(approver.prompts, what).toHaveLength(0);
      expect(s.app.owner.list()).toHaveLength(0);
      expect(s.google.writes).toHaveLength(0);
    }
  });
  it("a new account with the same name cannot use the approval", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gcal_delete_event.run(s));
    s.app.owner.decide(id, "allow_once");
    s.app.db.prepare("UPDATE email_accounts SET created_at = '2030-01-01T00:00:00.000Z'").run();
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false });
    expect(s.google.writes).toHaveLength(0);
  });
});

describe("HTTP 401 to a write", () => {
  it.each(TOOLS)("%s: a new token, a new read and one more try", async (tool) => {
    const s = setup();
    const r = await CALLS[tool].run(s);
    s.google.nextWrite = [status(401)];
    const reads = s.google.eventReads.length;
    expect(await s.approve(r)).toMatchObject({ changed: true });
    expect(s.google.writes.map((w) => w.token)).toEqual(["at-work", "at-work-1"]);
    // check_request reads nothing more when the approval is there, so there is one read for each try.
    expect(s.google.eventReads.length - reads).toBe(2);
    expect(s.google.calls.slice(-4).map((c) => c.method)).toEqual(["GET", s.google.writes[0]!.method, "GET", s.google.writes[0]!.method]);
  });
  it.each(TOOLS)("%s: the second read finds a change, a deny or a limit, so there is no second try", async (tool) => {
    const { event, run } = CALLS[tool];
    const cases: Array<[string, (s: ReturnType<typeof setup>) => void]> = [
      ["a change", (s) => s.google.change(event, { location: "Elsewhere" })],
      ["a new version", (s) => s.google.change(event, {})],
      ["a new guest", (s) => s.google.change(event, { attendees: [...s.google.get(event)!.attendees as object[], { email: "kim@rival.example" }] })],
      ["a limit", (s) => s.google.change(event, { recurrence: ["RRULE:FREQ=DAILY"] })],
      ["a deny", (s) => { s.rule("email://addr/sam@partner.example", "deny"); }],
    ];
    for (const [what, act] of cases) {
      const s = setup();
      const id = s.idOf(await run(s));
      s.app.owner.decide(id, "allow_once");
      s.google.nextWrite = [() => { act(s); return status(401)(); }];
      expect(await s.check(id), what).toMatchObject({ status: "not_available", changed: false });
      expect(s.google.writes, what).toHaveLength(1);
      expect(s.execution()).toEqual(["failed_before_send"]);
      expect(s.state(id)).toBe("denied");
    }
  });
  it("two refusals give the approval back, and no third try comes", async () => {
    const s = setup();
    const r = await CALLS.gcal_update_event.run(s);
    s.google.nextWrite = [status(401), status(401)];
    expect(await s.approve(r)).toMatchObject({ status: "not_available", changed: false });
    expect(s.google.writes).toHaveLength(2);
    expect(s.execution()).toEqual(["failed_before_send"]);
    expect(s.state(s.idOf(r))).toBe("approved_once");
    expect(await s.check(s.idOf(r))).toMatchObject({ changed: true });
  });
  it("a failed read after the first refusal is proof of no change", async () => {
    const s = setup();
    const r = await CALLS.gcal_update_event.run(s);
    s.google.nextWrite = [() => { s.google.nextRead = [status(503)]; return status(401)(); }];
    expect(await s.approve(r)).toMatchObject({ changed: false });
    expect(s.google.writes).toHaveLength(1);
    expect(s.execution()).toEqual(["failed_before_send"]);
    expect(s.state(s.idOf(r))).toBe("approved_once");
  });
});

describe("the result of a write", () => {
  it.each(TOOLS)("%s: a lost answer or a server error is unknown, and Warden refuses a retry", async (tool) => {
    for (const [what, answer] of [["a server error", status(503)], ["a lost connection", () => { throw new TypeError("fictional reset"); }], ...(tool === "gcal_delete_event" ? [] : [["an unreadable answer", () => new Response("<html>")] as const])] as Array<[string, () => Response]>) {
      const s = setup();
      const r = await CALLS[tool].run(s);
      s.google.nextWrite = [answer];
      expect(await s.approve(r), what).toMatchObject({ status: "not_available", changed: false, pending: null, message: expect.stringContaining("does not know") });
      expect(s.execution()).toEqual(["outcome_unknown"]);
      expect(await s.check(s.idOf(r))).toMatchObject({ changed: false, message: expect.stringContaining("does not know") });
      expect(s.google.writes, what).toHaveLength(1);
    }
  });
  it.each<[string, (e: Record<string, unknown>) => unknown]>([
    ["another event", (e) => ({ ...e, id: "other" })], ["no times", ({ id }) => ({ id })], ["no end", ({ end: _, ...e }) => e],
    ["a date that does not exist", (e) => ({ ...e, start: { dateTime: "2026-02-30T10:00:00Z" } })], ["a date and a time", (e) => ({ ...e, start: { date: "2026-10-16", dateTime: "2026-10-16T10:00:00Z" } })],
    ["an end before the start", (e) => ({ ...e, end: { dateTime: "2020-01-01T00:00:00Z" } })], ["a time that is not a text", (e) => ({ ...e, start: { dateTime: 5 } })],
  ])("HTTP 200 with %s is unknown, and no second write runs", async (_, bodyOf) => {
    for (const tool of ["gcal_update_event", "gcal_respond_event"] as const) {
      const s = setup();
      const r = await CALLS[tool].run(s);
      s.google.nextWrite = [() => new Response(JSON.stringify(bodyOf(s.google.get(CALLS[tool].event)!)))];
      expect(await s.approve(r)).toMatchObject({ status: "not_available", changed: false, message: expect.stringContaining("does not know") });
      expect(s.execution()).toEqual(["outcome_unknown"]);
      expect(await s.check(s.idOf(r))).toMatchObject({ changed: false, message: expect.stringContaining("does not know") });
      expect(s.google.writes).toHaveLength(1);
    }
  });
  it.each([[429, undefined, "approved_once"], [403, "rateLimitExceeded", "approved_once"], [403, "insufficientPermissions", "approved_once"], [403, "forbiddenForNonOrganizer", "denied"], [400, undefined, "denied"], [404, undefined, "denied"], [410, undefined, "denied"]] as const)(
    "HTTP %s (%s) is proof of no change, and the approval is then %s", async (code, reason, state) => {
      const s = setup();
      const r = await CALLS.gcal_update_event.run(s);
      s.google.nextWrite = [status(code, reason)];
      expect(await s.approve(r)).toMatchObject({ changed: false });
      expect(s.google.writes).toHaveLength(1);
      expect(s.execution()).toEqual(["failed_before_send"]);
      expect(s.state(s.idOf(r))).toBe(state);
      expect(s.audits().find((e) => e.write?.phase === "result")!.write).toMatchObject({ outcome: "failed_before_send", http_status: code });
    });
  it("does not call Google when the intent cannot be stored, and does not report success when the result cannot", async () => {
    for (const phase of ["intent", "result"]) {
      const s = setup();
      const r = await CALLS.gcal_delete_event.run(s);
      const append = s.app.audit.append.bind(s.app.audit);
      s.app.audit.append = ((e: Parameters<typeof append>[0]) => { if (e.write?.phase === phase) throw new Error("disk full"); return append(e); }) as typeof append;
      expect(await s.approve(r)).toMatchObject({ changed: false });
      expect(s.google.writes).toHaveLength(phase === "intent" ? 0 : 1);
      expect(s.state(s.idOf(r))).toBe(phase === "intent" ? "approved_once" : "delivered");
    }
  });
  it("two calls at the same time write one time", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gcal_update_event.run(s));
    s.app.owner.decide(id, "allow_once");
    const both = await Promise.all([s.check(id), s.check(id)]);
    expect(both.filter((r) => r.changed)).toHaveLength(1);
    expect(s.google.writes).toHaveLength(1);
  });
  it("a stored request with other content is not usable", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gcal_update_event.run(s));
    s.app.owner.decide(id, "allow_once");
    const column = (s.app.db.prepare("SELECT * FROM pending_requests WHERE id = ?").get(id) as Record<string, unknown>);
    const [name] = Object.entries(column).find(([, v]) => typeof v === "string" && v.includes("New title"))!;
    s.app.db.prepare(`UPDATE pending_requests SET ${name} = replace(${name}, 'New title', 'Bad title') WHERE id = ?`).run(id);
    expect(await s.check(id)).toMatchObject({ status: "not_available" });
    expect(s.google.writes).toHaveLength(0);
  });
});

describe("version 1 limits", () => {
  const limits: Array<[string, Record<string, unknown>]> = [
    ["a series", { recurrence: ["RRULE:FREQ=WEEKLY"] }], ["one date of a series", { recurringEventId: "base" }], ["a moved date of a series", { originalStartTime: { date: "2026-10-16" } }],
    ["attachments", { attachments: [{ fileUrl: "https://drive.google.com/x" }] }], ...["outOfOffice", "focusTime", "workingLocation", "birthday", "fromGmail"].map((eventType): [string, Record<string, unknown>] => [eventType, { eventType }]),
    ["a lock", { locked: true }], ["no end time", { endTimeUnspecified: true }], ["a cut guest list", { attendeesOmitted: true }], ["an unreadable guest", { attendees: [{ displayName: "Nobody" }] }],
  ];
  it.each(TOOLS)("%s refuses each special event, and the owner gets no request", async (tool) => {
    for (const [what, fields] of limits) {
      const s = setup();
      s.google.change(CALLS[tool].event, fields);
      const r = await CALLS[tool].run(s, allow());
      expect(r, what).toMatchObject({ status: "not_available", changed: false, pending: null, message: expect.stringMatching(/^Warden cannot change this event: /) });
      expect(s.app.owner.list()).toHaveLength(0);
      expect(s.google.writes).toHaveLength(0);
    }
  });
  it("refuses an event that another person organizes, and an answer that has no invitation", async () => {
    const s = setup();
    for (const r of [await CALLS.gcal_update_event.run(s, undefined, "invite"), await CALLS.gcal_delete_event.run(s, undefined, "invite")]) expect(r.message).toContain("another person organizes it");
    expect((await CALLS.gcal_respond_event.run(s, undefined, "team")).message).toContain("the owner organizes it");
    s.google.change("invite", { attendees: [{ email: "sam@partner.example" }] });
    expect((await CALLS.gcal_respond_event.run(s)).message).toContain("not in its guest list");
    s.google.put(FAMILY, { ...s.google.get("invite")!, attendees: [{ email: FAMILY, self: true }] });
    expect((await s.edit.respondEvent(s.ctx(), { event: uri("invite", FAMILY), response: "accepted", ...P })).message).toContain("primary calendar");
  });
  it("refuses a hidden guest list", async () => {
    const s = setup();
    s.google.change("invite", { guestsCanSeeOtherGuests: false });
    expect((await CALLS.gcal_respond_event.run(s)).message).toContain("whole guest list");
  });
  it("gives one answer for an unknown event, a deleted event, an unknown calendar and a read-only calendar", async () => {
    const s = setup();
    s.google.put(ME, { ...s.google.get("solo")!, id: "gone", status: "cancelled" });
    for (const event of [uri("nothing"), uri("gone"), uri("solo", "unknown@salvor.example"), uri("solo", "holidays@group.v.calendar.google.com")]) {
      expect(await s.edit.deleteEvent(s.ctx(), { event, ...P })).toEqual({ status: "not_available", source: "gcal", account: null, event_uri: null, changed: false, pending: null, message: EVENT_UNAVAILABLE });
    }
  });
});

describe("the input", () => {
  it.each([
    ["no field", {}], ["an empty title", { title: "  " }], ["only a start", { start: "2026-10-16T10:00:00Z" }], ["only a zone", { time_zone: "Europe/Lisbon" }], ["a time without a zone", { start: "2026-10-16T10:00:00", end: "2026-10-16T11:00:00" }],
    ["an end before the start", { start: "2026-10-16T10:00:00Z", end: "2026-10-16T09:00:00Z" }], ["a date and a time", { start: "2026-10-16", end: "2026-10-16T11:00:00Z" }], ["a date that does not exist", { start: "2026-02-30", end: "2026-03-01" }],
    ["30 February with a time", { start: "2026-02-30T10:00:00Z", end: "2026-03-02T11:00:00Z" }], ["30 February with a time as the end", { start: "2026-02-28T10:00:00Z", end: "2026-02-30T11:00:00Z" }],
    ["29 February of a usual year with a time", { start: "2025-02-29T10:00:00Z", end: "2025-02-29T11:00:00Z" }], ["29 February of a usual year", { start: "2026-02-29", end: "2026-02-29" }], ["29 February 2100", { start: "2100-02-29T10:00:00Z", end: "2100-02-29T11:00:00Z" }],
    ["31 April with an offset", { start: "2026-04-31T10:00:00+01:00", end: "2026-04-31T11:00:00+01:00" }], ["month 13", { start: "2026-13-01T10:00:00Z", end: "2026-13-01T11:00:00Z" }], ["day 0", { start: "2026-10-00T10:00:00Z", end: "2026-10-01T11:00:00Z" }], ["year 0", { start: "0000-10-16", end: "0000-10-16" }],
    ["hour 24", { start: "2026-10-16T24:00:00Z", end: "2026-10-17T01:00:00Z" }], ["minute 60", { start: "2026-10-16T10:60:00Z", end: "2026-10-16T12:00:00Z" }], ["second 60", { start: "2026-10-16T10:00:60Z", end: "2026-10-16T12:00:00Z" }], ["an offset that does not exist", { start: "2026-10-16T10:00:00+25:00", end: "2026-10-16T12:00:00+25:00" }],
    ["a bad zone", { start: "2026-10-16T10:00:00Z", end: "2026-10-16T11:00:00Z", time_zone: "Mars/Base" }], ["a bad address", { add_attendees: ["not an address"] }], ["the same guest twice", { add_attendees: ["a@b.example", "A@b.example"] }],
    ["add and remove", { add_attendees: ["a@b.example"], remove_attendees: ["a@b.example"] }], ["a control character", { title: "Den\u0007tist" }], ["a direction sign", { location: "Room \u202e1" }], ["a line break in the title", { title: "One\nTwo" }],
  ])("refuses %s before a request to Google", async (_, fields) => {
    const s = setup();
    expect(await s.edit.updateEvent(s.ctx(), { event: uri("solo"), ...fields, ...P })).toMatchObject({ status: "not_available", pending: null });
    expect(s.google.calls).toHaveLength(0);
  });
  it("needs the write scope, a known account, and a choice between accounts", async () => {
    const s = setup({ scope: READ });
    expect((await CALLS.gcal_update_event.run(s)).message).toContain("cannot change an event");
    const two = setup({ accounts: ["work", "home"] });
    two.google.calendars = [];
    expect((await two.edit.deleteEvent(two.ctx(), { event: uri("solo"), account: "nobody", ...P })).message).toContain("No Google account");
  });
});

const RSVP = "Warden asks Google to notify all guests of your answer. The organizer, boss@corp.example, and the other guests can see it. Google decides who gets an email.";
describe("the time in the approval", () => {
  const lisbon = (dateTime: string) => ({ dateTime, timeZone: "Europe/Lisbon" });
  const night = { start: lisbon("2026-10-25T01:10:00+01:00"), end: lisbon("2026-10-25T01:40:00+01:00") };
  const move = (s: ReturnType<typeof setup>, start: string, end: string, more = {}) => s.edit.updateEvent(s.ctx(), { event: uri("solo"), start, end, ...more, ...P });
  it("shows the move of one hour when the clock goes back in Lisbon on 25 October 2026", async () => {
    const s = setup();
    s.google.change("solo", night);
    const r = await move(s, "2026-10-25T01:10:00+00:00", "2026-10-25T01:40:00+00:00");
    const shown = lines(s.question(r));
    expect(shown["Time before"]).toBe("Sun 25 Oct 2026, 1:10 AM UTC+01:00 to 1:40 AM UTC+01:00 (Europe/Lisbon time)");
    expect(shown["Time after"]).toBe("Sun 25 Oct 2026, 1:10 AM UTC+00:00 to 1:40 AM UTC+00:00 (Europe/Lisbon time)");
    expect(shown.Time).toBeUndefined();
    await s.approve(r);
    expect(s.google.writes[0]!.body).toMatchObject({ start: { dateTime: "2026-10-25T01:10:00+00:00" }, end: { dateTime: "2026-10-25T01:40:00+00:00" } });
  });
  it("shows a change of the end only, of the zone only, and of a part of a second", async () => {
    const s = setup();
    s.google.change("solo", night);
    expect(lines(s.question(await move(s, "2026-10-25T01:10:00+01:00", "2026-10-25T01:40:00+00:00")))["Time after"]).toBe("Sun 25 Oct 2026, 1:10 AM UTC+01:00 to 1:40 AM UTC+00:00 (Europe/Lisbon time)");
    expect(lines(s.question(await move(s, "2026-10-25T01:10:00+01:00", "2026-10-25T01:40:00+01:00", { time_zone: "Europe/London" })))["Time after"]).toContain("(Europe/London time)");
    expect(lines(s.question(await move(s, "2026-10-25T01:10:00.0000005+01:00", "2026-10-25T01:40:00+01:00")))["Time after"]).toContain("1:10:00.0000005 AM UTC+01:00");
  });
  it("shows no change for another notation of the same time", async () => {
    const s = setup();
    s.google.change("solo", night);
    const shown = lines(s.question(await move(s, "2026-10-25T00:10:00.000Z", "2026-10-25T00:40:00Z")));
    expect(shown.Time).toContain("1:10 AM UTC+01:00");
    expect(shown["Time after"]).toBeUndefined();
  });
  it("shows that an event without a zone of its own gets one", async () => {
    const s = setup();
    s.google.change("solo", { start: { dateTime: night.start.dateTime }, end: { dateTime: night.end.dateTime } });
    const shown = lines(s.question(await move(s, night.start.dateTime, night.end.dateTime)));
    expect(shown["Time before"]).toContain("(Europe/Lisbon time, the zone of the calendar)");
    expect(shown["Time after"]).toContain("(Europe/Lisbon time)");
  });
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["a date and a time in the start", { date: "2026-10-16", dateTime: "2026-10-16T10:00:00Z" }, { dateTime: "2026-10-16T11:00:00Z" }],
    ["a date and a time in the end", { date: "2026-10-16" }, { date: "2026-10-17", dateTime: "2026-10-17T11:00:00Z" }],
    ["a date and a time in both", { date: "2026-10-16", dateTime: "2026-10-16T10:00:00Z" }, { date: "2026-10-17", dateTime: "2026-10-16T11:00:00Z" }],
    ["a start date and an end time", { date: "2026-10-16" }, { dateTime: "2026-10-17T11:00:00Z" }],
    ["an end time before the start", { dateTime: "2026-10-16T10:00:00+01:00" }, { dateTime: "2026-10-16T09:30:00+01:00" }],
    ["an end before the start in another offset", { dateTime: "2026-10-16T10:00:00+01:00" }, { dateTime: "2026-10-16T10:30:00+02:00" }],
    ["an end before the start by a part of a second", { dateTime: "2026-10-16T10:00:00.0000005Z" }, { dateTime: "2026-10-16T10:00:00.0000001Z" }],
    ["an end date before the start", { date: "2026-10-16" }, { date: "2026-10-15" }],
    ["an all-day event with no day", { date: "2026-10-16" }, { date: "2026-10-16" }],
  ])("refuses an event from Google with %s, before the approval and before the write", async (_, start, end) => {
    for (const tool of TOOLS) {
      const s = setup();
      const id = s.idOf(await CALLS[tool].run(s));
      s.app.owner.decide(id, "allow_once");
      // The version stays the same, so only the check of the times can stop the write.
      Object.assign(s.google.get(CALLS[tool].event)!, { start, end });
      expect(await s.check(id)).toMatchObject({ changed: false, message: EVENT_CHANGED });
      const approver = allow();
      expect((await CALLS[tool].run(s, approver)).message).toContain("cannot read all of its details");
      expect(approver.prompts).toHaveLength(0);
      expect(s.google.writes).toHaveLength(0);
    }
  });
  it("takes a timed event with no length", async () => {
    const s = setup();
    s.google.change("solo", { start: lisbon("2026-10-16T10:00:00+01:00"), end: lisbon("2026-10-16T10:00:00+01:00") });
    expect((await s.edit.deleteEvent(s.ctx(), { event: uri("solo"), ...P })).pending).not.toBeNull();
  });
  it("refuses an all-day end with no next day of four digits, before a request to Google", async () => {
    const s = setup();
    expect(await move(s, "9999-12-31", "9999-12-31")).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("9999-12-31") });
    expect(s.google.calls).toHaveLength(0);
    await s.approve(await move(s, "9999-12-30", "9999-12-30"));
    expect(s.google.writes[0]!.body).toMatchObject({ start: { date: "9999-12-30" }, end: { date: "9999-12-31" } });
  });
  it("refuses an event from Google with a date that does not exist", async () => {
    const s = setup();
    s.google.change("solo", { start: lisbon("2026-02-30T10:00:00Z"), end: lisbon("2026-03-02T11:00:00Z") });
    expect((await s.edit.deleteEvent(s.ctx(), { event: uri("solo"), ...P })).message).toContain("cannot read all of its details");
  });
});

describe("the additional guests", () => {
  const sam = { email: "sam@partner.example", displayName: "Sam Example", responseStatus: "accepted" };
  it.each([[2, "(“Sam Example”, accepted) (+2 additional guests)"], [1, "(“Sam Example”, accepted) (+1 additional guest)"], [0, "(“Sam Example”, accepted)"]])("%s: the guest row shows them", async (additionalGuests, words) => {
    const s = setup();
    s.google.change("team", { attendees: [{ ...sam, additionalGuests }] });
    expect(lines(s.question(await CALLS.gcal_delete_event.run(s))).Guests).toBe(`sam@partner.example ${words}`);
  });
  it.each(TOOLS)("%s: a new number after the approval stops the write", async (tool) => {
    const s = setup();
    const people = s.google.get(CALLS[tool].event)!.attendees as Array<Record<string, unknown>>;
    const withMore = (additionalGuests: number) => ({ attendees: people.map((a) => a.email === sam.email ? { ...a, additionalGuests } : a) });
    s.google.change(CALLS[tool].event, withMore(2));
    const id = s.idOf(await CALLS[tool].run(s));
    s.app.owner.decide(id, "allow_once");
    // The version stays the same here, so only the number can stop the write.
    Object.assign(s.google.get(CALLS[tool].event)!, withMore(3));
    expect(await s.check(id)).toMatchObject({ changed: false, message: EVENT_CHANGED });
    expect(s.google.writes).toHaveLength(0);
  });
  it("of the owner count as guests, so no rule can allow the change", async () => {
    const s = setup();
    s.rule(`gcal:calendar:${ME}`, "allow", "update");
    s.google.change("solo", { attendees: [{ email: ME, self: true, responseStatus: "accepted", additionalGuests: 2 }] });
    const r = await s.edit.updateEvent(s.ctx(), { event: uri("solo"), title: "New title", ...P });
    expect(r.pending).not.toBeNull();
    expect(lines(s.question(r)).Notifications).not.toContain("no guests");
  });
});

describe("the approval text", () => {
  it("keeps each quotation mark, and shows a change of one", async () => {
    const s = setup();
    s.google.change("solo", { summary: 'The "big" day', location: "Bay 2, 12' clearance", description: "12\u2033 and “curly”" });
    const shown = lines(s.question(await s.edit.updateEvent(s.ctx(), { event: uri("solo"), title: "The 'big' day", location: 'Bay 2, 12" clearance', ...P })));
    expect(shown).toMatchObject({ "Title before": '“The "big" day”', "Title after": "“The 'big' day”", "Location before": "“Bay 2, 12' clearance”", "Location after": '“Bay 2, 12" clearance”', Description: "“12\u2033 and “curly””" });
  });
  it("a name with quotation marks cannot look like one more guest", async () => {
    const s = setup();
    s.google.change("team", { attendees: [{ email: "sam@partner.example", displayName: 'Sam", accepted), boss@corp.example (”Bo', responseStatus: "accepted" }, { email: "bay@partner.example", displayName: 'Bay 2, 12" clearance', responseStatus: "accepted" }] });
    expect(lines(s.question(await CALLS.gcal_delete_event.run(s))).Guests).toBe('sam@partner.example (“Sam\\", accepted), boss@corp.example (\\”Bo”, accepted), bay@partner.example (“Bay 2, 12" clearance”, accepted)');
  });
  it("shows a change with each field before and after", async () => {
    const s = setup();
    const r = await s.edit.updateEvent(s.ctx(), { event: uri("team"), title: "Planning 2", start: "2026-10-17T14:00:00+01:00", end: "2026-10-17T15:00:00+01:00", description: "Line one\nLine two", add_attendees: ["kim@partner.example"], ...P });
    const text = s.question(r);
    expect(text.split("\n")[0]).toBe("Change an event in your calendar “Work”.");
    expect(lines(text)).toEqual({
      Calendar: `“Work” (${ME}), in the Google account ${ME} (work)`,
      "Title before": "“Planning”", "Title after": "“Planning 2”",
      "Time before": "Fri 16 Oct 2026, 10:00 AM UTC+01:00 to 11:30 AM UTC+01:00 (Europe/Lisbon time)", "Time after": "Sat 17 Oct 2026, 2:00 PM UTC+01:00 to 3:00 PM UTC+01:00 (Europe/Lisbon time)",
      Location: "“Room 1, Sample Street”", "Description before": "“Bring the card”", "Description after": "“Line one\\nLine two”",
      "Guests before": `${ME} (you, no answer yet), sam@partner.example (“Sam Example”, accepted)`,
      "Guests after": `${ME} (you, no answer yet), sam@partner.example (“Sam Example”, accepted), kim@partner.example (new)`,
      Organizer: ME, Repeats: "No", "Video meeting": "https://meet.example/abc (stays the same)",
      Notifications: "Warden asks Google to notify the guests about this change. Google decides who gets an email.",
    });
    // The request row holds the headline only.
    expect(s.app.pending.get(s.idOf(r))!.question).toBe("Change an event in your calendar “Work”.");
  });
  it("shows a deletion and an answer", async () => {
    const s = setup();
    const gone = lines(s.question(await s.edit.deleteEvent(s.ctx(), { event: uri("team"), notify_guests: true, ...P })));
    expect(gone).toMatchObject({ Title: "“Planning”", Notifications: "Warden asks Google to notify the guests that the event is canceled. Google decides who gets an email.", "Video meeting": "https://meet.example/abc" });
    const text = s.question(await s.edit.respondEvent(s.ctx(), { event: uri("invite"), response: "declined", ...P }));
    expect(text.split("\n")[0]).toBe("Answer No (declined) to an invitation in your calendar “Work”.");
    expect(lines(text)).toMatchObject({ "Your answer now": "no answer yet", "Your new answer": "No (declined)", Organizer: "boss@corp.example (“Bo Boss”)", Notifications: RSVP });
  });
  it("no text makes a row of its own", async () => {
    const s = setup();
    s.google.change("solo", { summary: "Safe\nNotifications: nobody", location: "👩\u200d💻 desk" });
    const text = s.question(await s.edit.deleteEvent(s.ctx(), { event: uri("solo"), ...P }));
    expect(text).toContain("Title: “Safe\\nNotifications: nobody”");
    expect(text).toContain("Location: “👩\u200d💻 desk”");
    expect(text.split("\n").filter((l) => l.startsWith("Notifications:"))).toHaveLength(1);
  });
  it("shows a calendar day event with its days", async () => {
    const s = setup();
    s.google.change("solo", { start: { date: "2026-10-19" }, end: { date: "2026-10-21" } });
    expect(s.question(await s.edit.deleteEvent(s.ctx(), { event: uri("solo"), ...P }))).toContain("Time: Mon 19 Oct 2026 to Tue 20 Oct 2026, all day");
  });
});

describe("the characters of a text", () => {
  const prohibited: Array<[string, string]> = [["a NUL", "\u0000"], ["a bell", "\u0007"], ["an escape", "\u001b"], ["a carriage return", "\r"], ["a carriage return with a line break", "\r\n"], ["a DEL", "\u007f"], ["a C1 control", "\u0085"],
    ["a direction override", "\u202e"], ["a direction embedding", "\u202a"], ["a direction isolate", "\u2066"], ["the end of an isolate", "\u2069"], ["a left-to-right mark", "\u200e"], ["a right-to-left mark", "\u200f"], ["an Arabic letter mark", "\u061c"]];
  it.each(prohibited)("%s in a new text stops the call before a request to Google", async (_, sign) => {
    const s = setup();
    const approver = allow();
    // At the end too: the trim must not remove it without a word.
    for (const field of ["title", "location", "description"]) for (const text of [`A${sign}B`, `A${sign}`]) {
      expect(await s.edit.updateEvent(s.ctx(approver), { event: uri("solo"), [field]: text, ...P })).toMatchObject({ pending: null, changed: false, message: expect.stringContaining(`from ${field}`) });
    }
    expect(approver.prompts).toHaveLength(0);
    expect(s.google.calls).toHaveLength(0);
  });

  const PERSIAN = "می\u200cخواهم";
  const ordinary: Array<[string, string, string]> = [
    ["a carriage return", "Agenda\r\nBudget review", "Agenda\\r\\nBudget review"], ["Persian text", PERSIAN, PERSIAN], ["a joiner outside an emoji", "A\u200dB", "A\u200dB"],
    ["an emoji that is not in the Unicode list", "👩\u200d🚒\u200d🐕 ❤", "👩\u200d🚒\u200d🐕 ❤"], ["a no-break space", "A\u00a0B", "A\\u{00A0}B"], ["a control character", "A\u0007B", "A\\u{0007}B"], ["a direction override", "A\u202eB", "A\\u{202E}B"],
    ["a direction isolate", "A\u2066B\u2069", "A\\u{2066}B\\u{2069}"], ["a zero-width space", "A\u200bB", "A\\u{200B}B"], ["a tag outside a flag", "A\u{e0041}B", "A\\u{E0041}B"], ["a line separator", "A\u2028B", "A\\u{2028}B"], ["half a pair", "A\ud800B", "A\\u{D800}B"],
  ];
  describe.each(ordinary)("%s in the event", (_, value, shown) => {
    it.each(TOOLS)("does not stop %s", async (tool) => {
      const s = setup();
      s.google.calendars[0]!.summary = value;
      const { event, run } = CALLS[tool];
      const old = s.google.get(event)!;
      s.google.change(event, { description: value, location: value, ...(tool === "gcal_update_event" ? {} : { summary: value }), organizer: { ...old.organizer as object, displayName: value },
        attendees: (old.attendees as object[]).map((a) => ({ ...a, displayName: value })) });
      const first = await run(s);
      const card = lines(s.question(first));
      expect(card).toMatchObject({ Description: `“${shown}”`, Location: `“${shown}”`, ...(tool === "gcal_update_event" ? { "Title after": "“New title”" } : { Title: `“${shown}”` }) });
      for (const label of ["Calendar", "Guests", "Organizer"]) expect(card[label], label).toContain(`“${shown}”`);
      expect(await s.approve(first)).toMatchObject({ status: "ok", changed: true });
      expect(s.google.writes).toHaveLength(1);
      if (tool === "gcal_update_event") expect(s.google.writes[0]!.body).toEqual({ summary: "New title" });
      if (tool !== "gcal_delete_event") expect(s.google.get(event)!.description).toBe(value);
    });
  });
  it("a new character in an unchanged text after the approval still stops the write", async () => {
    const s = setup();
    const first = await CALLS.gcal_update_event.run(s);
    s.google.change("team", { description: "Bring the card\r" });
    expect(await s.approve(first)).toMatchObject({ changed: false, message: EVENT_CHANGED });
    expect(s.google.writes).toHaveLength(0);
  });

  it.each([["the number of spaces", "A B", "A  B"], ["an emoji", "Love 👩", "Love 👩\u200d💻"], ["the style of an emoji", "Love ❤", "Love ❤\ufe0f"], ["the joiner of an emoji", "👩💻", "👩\u200d💻"], ["a Persian joiner", PERSIAN.replace("\u200c", ""), PERSIAN]])(
    "a change of only %s succeeds, in both directions", async (_, one, two) => {
      for (const [now, next] of [[one, two], [two, one]] as const) {
        const s = setup();
        s.google.change("solo", { summary: now, location: now, description: now });
        const approver = allow();
        expect(await s.edit.updateEvent(s.ctx(approver), { event: uri("solo"), title: next, location: next, description: next, ...P })).toMatchObject({ status: "ok", changed: true });
        const card = lines(calendarPromptText(approver.prompts[0]!));
        for (const label of ["Title", "Location", "Description"]) expect(card).toMatchObject({ [`${label} before`]: `“${now}”`, [`${label} after`]: `“${next}”` });
        expect(s.google.writes[0]!.body).toEqual({ summary: next, location: next, description: next });
      }
    });
  it("a new text with an unusual character shows it as a code, and Google gets the character", async () => {
    const s = setup();
    const r = await s.edit.updateEvent(s.ctx(), { event: uri("solo"), title: "Den\u200btist", ...P });
    expect(lines(s.question(r))["Title after"]).toBe("“Den\\u{200B}tist”");
    await s.approve(r);
    expect(s.google.writes[0]!.body).toEqual({ summary: "Den\u200btist" });
  });
});
