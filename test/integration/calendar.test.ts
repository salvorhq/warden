import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";

let app: ReturnType<typeof makeApp>;
let api: FakeCalendarApi;
let http: Awaited<ReturnType<typeof startHttp>>;
const tokens: Record<string, string> = {};
const clients: Client[] = [];

beforeEach(async () => {
  api = new FakeCalendarApi();
  app = makeApp({}, undefined, { calendarApiFor: () => api });
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000,
    scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}` });
  tokens["form"] = app.agents.add("form-agent").token;
  tokens["owner"] = app.agents.add("owner-agent", { approvalMode: "owner" }).token;
  tokens["form-chat"] = app.agents.add("form-chat-agent", { chatApproval: true }).token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
});

async function connect(agent: string, answer?: string | "fail") {
  const client = new Client({ name: `test-${agent}`, version: "1" }, { capabilities: answer ? { elicitation: { form: {} } } : {} });
  if (answer === "fail") client.setRequestHandler(ElicitRequestSchema, async () => { throw new Error("The form did not open."); });
  else if (answer) client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "accept", content: { query: answer } }) as never);
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${tokens[agent]}` } } }));
  clients.push(client);
  return client;
}

describe("calendar tools over MCP", () => {
  it("list, get and create return output that matches the declared schema", async () => {
    const client = await connect("form", "allow_once");
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).not.toBe(true);
      return r.structuredContent as { status: string; events: Array<{ uri: string; title: string }>; calendars: unknown[]; created: boolean; pending: { request_id: string } | null };
    };
    expect((await call("gcal_list_calendars", { purpose: "Plan the week" })).calendars).toHaveLength(3);
    const events = await call("gcal_list_events", { time_min: "2026-10-15T00:00:00Z", time_max: "2026-10-22T00:00:00Z", purpose: "Plan the week" });
    expect(events.events.map((e) => e.title)).toEqual(["Planning with Sam", "Standup", "Day off"]);
    expect((await call("gcal_get_event", { event: events.events[0]!.uri, purpose: "Plan the week" })).events).toHaveLength(1);
    const asked = await call("gcal_create_event", { calendar: "family123@group.calendar.google.com", title: "Fictional lunch",
      start: "2026-10-20T12:00:00Z", end: "2026-10-20T13:00:00Z", purpose: "Book lunch" });
    // A new event waits for the owner, also when the client shows forms.
    expect(asked).toMatchObject({ created: false, pending: { request_id: expect.any(String) } });
    app.owner.decide(asked.pending!.request_id, "allow_once");
    expect((await call("check_request", { request_id: asked.pending!.request_id })).created).toBe(true);
  });

  it("owner approval: check_request returns the calendar fields after the owner allows", async () => {
    const client = await connect("owner");
    const first = await client.callTool({ name: "gcal_create_event", arguments: { title: "Fictional call", start: "2026-10-20T12:00:00Z",
      end: "2026-10-20T12:30:00Z", purpose: "Book a call" } });
    const pending = (first.structuredContent as { pending: { request_id: string } }).pending;
    expect(api.inserted).toEqual([]);
    app.owner.decide(pending.request_id, "allow_once");
    const done = await client.callTool({ name: "check_request", arguments: { request_id: pending.request_id } });
    expect(done.isError).not.toBe(true);
    expect(done.structuredContent).toMatchObject({ status: "ok", created: true, events: [{ title: "Fictional call" }], items: [] });
    expect(api.inserted).toHaveLength(1);
  });

  it("over MCP, a form-capable client with chat approval cannot approve its own event through approve_request", async () => {
    // The form fails, so the request stays pending. The agent then tries to answer for the owner.
    const client = await connect("form-chat", "fail");
    const first = await client.callTool({ name: "gcal_create_event", arguments: { title: "Fictional call", start: "2026-10-20T12:00:00Z",
      end: "2026-10-20T12:30:00Z", purpose: "Book a call" } });
    const pending = (first.structuredContent as { pending: { request_id: string } | null }).pending;
    expect(pending).not.toBeNull();
    const r = await client.callTool({ name: "approve_request", arguments: { request_id: pending!.request_id, decision: "allow_once" } });
    expect(r.structuredContent).toMatchObject({ created: false });
    expect((r.structuredContent as { message: string }).message).toContain("needs the owner's own answer");
    expect(api.inserted).toEqual([]);
    expect(app.pending.get(pending!.request_id)!.items[0]!.state).toBe("pending");
  });

  it("says that event text is untrusted in the tool descriptions", async () => {
    const client = await connect("form");
    const tools = (await client.listTools()).tools.filter((t) => t.name.startsWith("gcal_"));
    for (const name of ["gcal_list_events", "gcal_get_event"]) expect(tools.find((t) => t.name === name)!.description).toMatch(/untrusted/);
  });
});
