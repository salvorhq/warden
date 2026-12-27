import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarScopeError } from "../../src/calendar/api.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { GranolaVault, type GranolaCredentials } from "../../src/granola/credentials.js";
import { startHttp } from "../../src/http.js";
import { buildMcpServer } from "../../src/mcp/server.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { MemorySource } from "../helpers/fake-granola.js";

const GCAL = ["gcal_create_event", "gcal_delete_event", "gcal_get_event", "gcal_list_calendars", "gcal_list_events", "gcal_respond_event", "gcal_update_event"];
/** the read tools are always listed. the tools that add, change, delete or answer an event need the Calendar write scope. */
const GCAL_READ = ["gcal_get_event", "gcal_list_calendars", "gcal_list_events"];
const GRANOLA = ["granola_ask", "granola_get_meeting", "granola_get_transcript", "granola_list_folders", "granola_list_meetings"];
/** A distinct, fictional account ID, so that a test can prove that no error message names it. */
const ACCOUNT = "acct-fictional7";
const ALL_SCOPES = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`;
const READ_SCOPES = `${GMAIL_READONLY} ${CALENDAR_READONLY}`;
const token = (scope: string) => ({ access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope });
/** Fictional Granola credentials only. */
const granolaCreds = (): GranolaCredentials => ({
  resource: "https://mcp.example/mcp",
  server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
  client: { client_id: "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
  tokens: { access_token: "FICTIONAL-ACCESS", refresh_token: "FICTIONAL-REFRESH", expires_at: Date.now() + 3_600_000 },
  fingerprint: { all: "fictional-all", tools: { search_meetings: "fictional-hash" } },
});

let googleDir: string;
let granolaDir: string;
let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
let agentToken: string;
let api: FakeCalendarApi;
const clients: Client[] = [];

beforeEach(async () => {
  googleDir = mkdtempSync(join(tmpdir(), "warden-gcal-toolset-"));
  granolaDir = mkdtempSync(join(tmpdir(), "warden-gcal-granola-"));
  api = new FakeCalendarApi();
  app = makeApp({}, undefined, { calendarApiFor: () => api, googleHome: googleDir, granolaSource: new MemorySource(), granolaHome: granolaDir, toolSetPollMs: 50 });
  app.emailAccounts.add(ACCOUNT, "alex@salvor.example", "api");
  app.emailAccounts.setStatus(ACCOUNT, "ok");
  agentToken = app.agents.add("client-bot").token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
  app.close();
  rmSync(googleDir, { recursive: true, force: true });
  rmSync(granolaDir, { recursive: true, force: true });
});

async function connect() {
  const client = new Client({ name: "t", version: "1" });
  const changes = { count: 0 };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes.count++; });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${agentToken}` } } }));
  clients.push(client);
  return { client, changes };
}
const toolsWith = async (client: Client, prefix: string) => (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith(prefix)).sort();
const waitFor = (check: () => boolean | Promise<boolean>) => vi.waitFor(async () => { if (!await check()) throw new Error("not yet"); }, { timeout: 3000, interval: 20 });
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

const SERVICES = "Connections page of the Warden web app";
const P = { purpose: "A fictional test" };
const NEW_EVENT = { title: "Fictional dinner", start: "2026-10-17T19:00:00+01:00", end: "2026-10-17T21:00:00+01:00", ...P };
const READ_CALLS = [["gcal_list_calendars", P], ["gcal_list_events", P], ["gcal_get_event", { event: "gcal:event:primary:evt001", ...P }]] as const;
const CALLS = [...READ_CALLS, ["gcal_create_event", NEW_EVENT]] as const;
const errorText = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as Array<{ type: string; text: string }>)[0]!.text;

describe("Calendar read tools are always visible", () => {
  it("lists the gcal_* read tools with no Google account, and each call returns the not-connected error", async () => {
    app.emailAccounts.remove(ACCOUNT);
    const { client } = await connect();
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL_READ);
    for (const [name, args] of READ_CALLS) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBe(true);
      expect(errorText(r)).toContain("Google Calendar access is not connected");
      expect(errorText(r)).toContain(SERVICES);
      expect(errorText(r)).toContain("warden google connect");
      expect(errorText(r)).not.toMatch(/disabled|not found/);
    }
    // the hidden write tool is refused by the SDK, before the flow and Google.
    expect((await client.callTool({ name: "gcal_create_event", arguments: NEW_EVENT })).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it("lists the gcal_* read tools with a Gmail-only token, and each call returns the not-connected error", async () => {
    app.googleTokens.save(ACCOUNT, token(GMAIL_READONLY));
    const { client } = await connect();
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL_READ);
    for (const [name, args] of READ_CALLS) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBe(true);
      expect(errorText(r)).toContain("Google Calendar access is not connected");
      expect(errorText(r)).toContain(SERVICES);
      expect(errorText(r)).not.toMatch(/disabled|not found/);
    }
    expect((await client.callTool({ name: "gcal_create_event", arguments: NEW_EVENT })).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it("after a disconnect, the read tools stay and a call returns the not-connected error", async () => {
    app.googleTokens.save(ACCOUNT, token(ALL_SCOPES));
    const { client } = await connect();
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL);
    expect((await client.callTool({ name: "gcal_list_calendars", arguments: P })).isError).toBeFalsy();
    app.googleTokens.remove(ACCOUNT);
    const r = await client.callTool({ name: "gcal_list_events", arguments: P });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toContain(SERVICES);
    await waitFor(async () => JSON.stringify(await toolsWith(client, "gcal_")) === JSON.stringify(GCAL_READ));
  });

  it("Google's scope refusal at call time returns the not-connected error", async () => {
    app.googleTokens.save(ACCOUNT, token(ALL_SCOPES));
    const { client } = await connect();
    api.failNext = new CalendarScopeError(ACCOUNT);
    const r = await client.callTool({ name: "gcal_list_events", arguments: P });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toContain(SERVICES);
  });

  it("an unknown gcal_* name keeps the SDK error", async () => {
    const { client } = await connect();
    const unknown = await client.callTool({ name: "gcal_no_such_tool", arguments: P });
    expect(unknown.isError).toBe(true);
    expect(errorText(unknown)).toContain("not found");
  });
});

describe("No error message names the Google account ID", () => {
  const noId = (r: Awaited<ReturnType<Client["callTool"]>>) => {
    expect(r.isError).toBe(true);
    expect(errorText(r)).not.toContain(ACCOUNT);
    expect(JSON.stringify(r)).not.toContain(ACCOUNT);
  };

  it("a Gmail-only token: every tool", async () => {
    app.googleTokens.save(ACCOUNT, token(GMAIL_READONLY));
    const { client } = await connect();
    for (const [name, args] of CALLS) noId(await client.callTool({ name, arguments: args }));
  });

  it("read scope only: gcal_create_event on the read-only account, while another account can write", async () => {
    app.googleTokens.save(ACCOUNT, token(READ_SCOPES));
    app.emailAccounts.add("work", "alex@work.example", "api");
    app.emailAccounts.setStatus("work", "ok");
    app.googleTokens.save("work", token(ALL_SCOPES));
    const { client } = await connect();
    noId(await client.callTool({ name: "gcal_create_event", arguments: { ...NEW_EVENT, account: ACCOUNT } }));
  });

  it("an account that needs a new sign-in", async () => {
    app.googleTokens.save(ACCOUNT, token(ALL_SCOPES));
    app.emailAccounts.setStatus(ACCOUNT, "needs_reconnect");
    const { client } = await connect();
    noId(await client.callTool({ name: "gcal_list_calendars", arguments: P }));
  });

  it("Google's scope refusal at call time", async () => {
    app.googleTokens.save(ACCOUNT, token(ALL_SCOPES));
    const { client } = await connect();
    api.failNext = new CalendarScopeError(ACCOUNT);
    noId(await client.callTool({ name: "gcal_list_events", arguments: P }));
  });

  it("a session that lost its authorization", async () => {
    app.googleTokens.save(ACCOUNT, token(GMAIL_READONLY));
    const agent = app.agents.get("client-bot")!;
    const server = buildMcpServer(app, testConfig(), agent, { isAuthorized: () => false });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(clientSide);
    clients.push(client);
    // The call stops before any account check: a plain not_available result, with no account and no data.
    const r = await client.callTool({ name: "gcal_list_calendars", arguments: P });
    expect(r.structuredContent).toMatchObject({ status: "not_available", account: null, calendars: [] });
    expect(JSON.stringify(r)).not.toContain(ACCOUNT);
  });
});

describe("Calendar and tools/list_changed", () => {
  it("a read-only Calendar connect or disconnect sends no tools/list_changed and keeps the read tools", async () => {
    const { client, changes } = await connect();
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL_READ);
    app.googleTokens.save(ACCOUNT, token(READ_SCOPES));
    await settle();
    app.emailAccounts.setStatus(ACCOUNT, "needs_reconnect");
    await settle();
    app.googleTokens.remove(ACCOUNT);
    await settle();
    expect(changes.count).toBe(0);
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL_READ);
  });

  it("the Calendar write scope shows gcal_create_event, and losing it hides the tool again", async () => {
    app.googleTokens.save(ACCOUNT, token(READ_SCOPES));
    const { client, changes } = await connect();
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL_READ);
    app.googleTokens.save(ACCOUNT, token(ALL_SCOPES));
    await waitFor(() => changes.count === 1);
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL);
    app.googleTokens.save(ACCOUNT, token(READ_SCOPES));
    await waitFor(() => changes.count === 2);
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL_READ);
  });

  it("a Calendar connect and disconnect does not break tools/list_changed for Granola", async () => {
    const { client, changes } = await connect();
    expect(await toolsWith(client, "granola_")).toEqual([]);
    app.googleTokens.save(ACCOUNT, token(READ_SCOPES));
    new GranolaVault(granolaDir).save(granolaCreds());
    await waitFor(() => changes.count === 1);
    expect(await toolsWith(client, "granola_")).toEqual(GRANOLA);
    app.googleTokens.remove(ACCOUNT);
    new GranolaVault(granolaDir).remove();
    await waitFor(() => changes.count === 2);
    expect(await toolsWith(client, "granola_")).toEqual([]);
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL_READ);
    await settle();
    expect(changes.count).toBe(2);
  });
});

describe("A read-only Calendar account gets the read tools only", () => {
  it("lists the read tools, the reads reach Google, and the session instructions name only the read tools", async () => {
    app.googleTokens.save(ACCOUNT, token(READ_SCOPES));
    app.rules.setOwnerRule("client-bot", "gcal:*", "allow", "*");
    const { client } = await connect();
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL_READ);
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("Google Calendar events");
    expect(instructions).toContain("gcal_list_events");
    expect(instructions).not.toContain("gcal_create_event");
    const r = await client.callTool({ name: "gcal_list_calendars", arguments: P });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "ok" });
    expect((r.structuredContent as { calendars: unknown[] }).calendars.length).toBeGreaterThan(0);
    expect(api.calls).toContain("calendars");
  });

  it("refuses a call to the hidden gcal_create_event, and nothing reaches Google", async () => {
    app.googleTokens.save(ACCOUNT, token(READ_SCOPES));
    const { client } = await connect();
    const r = await client.callTool({ name: "gcal_create_event", arguments: NEW_EVENT });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toContain("gcal_create_event");
    expect(api.calls).toEqual([]);
    expect(api.inserted).toEqual([]);
  });

  it("with a full account too: gcal_create_event shows, and a new event on the read-only account gets the read-only tool error", async () => {
    app.googleTokens.save(ACCOUNT, token(READ_SCOPES));
    app.emailAccounts.add("work", "alex@work.example", "api");
    app.emailAccounts.setStatus("work", "ok");
    app.googleTokens.save("work", token(ALL_SCOPES));
    // An allow rule for every operation, so only the missing write scope can refuse the new event.
    app.rules.setOwnerRule("client-bot", "gcal:*", "allow", "*");
    const { client } = await connect();
    expect(await toolsWith(client, "gcal_")).toEqual(GCAL);
    expect(client.getInstructions()).toContain("gcal_create_event");
    const r = await client.callTool({ name: "gcal_create_event", arguments: { ...NEW_EVENT, account: ACCOUNT } });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toContain("Google Calendar is read only for this Google account");
    expect(errorText(r)).toContain(SERVICES);
    expect(errorText(r)).toContain("warden google reconsent <account>");
    expect(api.calls.filter((c) => c.startsWith("insert:"))).toEqual([]);
    expect(api.inserted).toEqual([]);
  });
});
