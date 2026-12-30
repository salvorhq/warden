import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_MODIFY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { buildMcpServer } from "../../src/mcp/server.js";
import type { AnyTenantContext } from "../../src/tenant-context.js";
import { makeApp, testConfig } from "../helpers.js";
import { GOOGLE_TOOLS } from "../helpers/google-tools.js";
import { hostedApp } from "../helpers/hosted-app.js";

/**
 * HAR-125: a client can keep an old tools/list. Self-hosted Warden lists the same Google tools for every account state,
 * and the call gives the reason. The hosted profile still lists them by scope and account state.
 */
const P = { purpose: "A fictional test" };
const EVENT = { event: "gcal:event:primary:evt001", ...P };
const FILE = { file: "gdrive:file:FictionalFile001", ...P };
const DRAFT = { draftId: "fictional1", ...P };
const MESSAGE = { messageId: "fictional1", ...P };
const MAIL = { to: ["kim@partner.example"], subject: "Hi", body: "Fictional", ...P };

const DRIVE_READS: Record<string, object> = {
  gdrive_search: P, gdrive_list_folder: P, gdrive_get_file: FILE, gdrive_read_file: FILE,
};
const DRIVE_WRITES: Record<string, object> = {
  gdrive_create_file: { name: "Plan", type: "document", ...P },
  gdrive_upload_file: { name: "plan.txt", mime_type: "text/plain", data_base64: "aGk=", ...P },
  gdrive_update_file: { name: "New name", ...FILE },
  gdrive_move_file: { folder: "root", ...FILE },
};
const DRIVE_EDITS: Record<string, object> = {
  gdrive_trash_file: FILE, gdrive_restore_file: FILE,
  gdrive_copy_file: { folder: "gdrive:folder:FictionalFolder1", name: "Copy", ...FILE },
  gdrive_share_file: { email: "kim@partner.example", role: "reader", ...FILE },
};
const CALENDAR_CREATE: Record<string, object> = { gcal_create_event: { title: "Fictional dinner", start: "2026-10-17T19:00:00+01:00", end: "2026-10-17T21:00:00+01:00", ...P } };
const CALENDAR_EDITS: Record<string, object> = {
  gcal_update_event: { title: "New title", ...EVENT }, gcal_delete_event: EVENT, gcal_respond_event: { response: "accepted", ...EVENT },
};
const GMAIL_WRITES: Record<string, object> = {
  gmail_create_draft: MAIL, gmail_update_draft: { ...DRAFT, ...MAIL }, gmail_delete_draft: DRAFT, gmail_send_draft: DRAFT,
  gmail_send_message: MAIL, gmail_modify_labels: { addLabels: ["STARRED"], ...MESSAGE }, gmail_trash_message: MESSAGE,
};
const WRITES = { ...DRIVE_WRITES, ...DRIVE_EDITS, ...CALENDAR_CREATE, ...CALENDAR_EDITS, ...GMAIL_WRITES };
const GATED = { ...DRIVE_READS, ...WRITES };
const CALENDAR_READS = ["gcal_get_event", "gcal_list_calendars", "gcal_list_events"];
const ALL = [...Object.keys(GATED), ...CALENDAR_READS].sort();
it("the shared list of the other tests has the same tools", () => expect([...GOOGLE_TOOLS].sort()).toEqual(ALL));

const READ = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${DRIVE_READONLY}`;
const FULL = `${READ} ${CALENDAR_EVENTS} ${DRIVE} ${GMAIL_MODIFY}`;
const token = (scope: string) => ({ access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope });
type Status = "ok" | "needs_reconnect" | "unavailable";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const end of cleanup.splice(0).reverse()) await end(); vi.unstubAllGlobals(); });

function selfHosted(o: { scope?: string; status?: Status } | null) {
  const google = vi.fn(async () => { throw new Error("A refused call reached Google."); });
  // Its own token folder. The default folder keeps the tokens of the case before.
  const googleHome = mkdtempSync(join(tmpdir(), "warden-google-listed-"));
  const app = makeApp({}, undefined, { googleFetch: google as unknown as typeof fetch, googleHome, toolSetPollMs: 20 });
  cleanup.push(() => { app.close(); rmSync(googleHome, { recursive: true, force: true }); });
  if (o) {
    app.emailAccounts.add("personal", "alex@salvor.example", "api");
    app.emailAccounts.setStatus("personal", o.status ?? "ok");
    if (o.scope !== undefined) app.googleTokens.save("personal", token(o.scope));
  }
  // Every rule allows, so only the account check can refuse a call.
  app.agents.add("client-bot");
  for (const target of ["gcal:*", "gdrive:*"]) app.rules.setOwnerRule("client-bot", target, "allow", "*");
  return { app, google };
}

async function connect(app: AnyTenantContext, agent = "client-bot") {
  const server = buildMcpServer(app, testConfig(), app.agents.get(agent)!);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  const changes = { count: 0 };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes.count++; });
  await Promise.all([server.connect(b), client.connect(a)]);
  cleanup.push(async () => { await client.close(); await server.close(); });
  return { client, changes };
}
const googleTools = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).filter((n) => /^(gcal|gdrive|gmail)_/.test(n)).sort();

const STATES = [
  { name: "a full sign-in", account: { scope: FULL } },
  { name: "needs_reconnect", account: { scope: FULL, status: "needs_reconnect" }, tools: GATED, codes: ["needs_reconnect"], says: /warden google reconsent/ },
  { name: "unavailable", account: { scope: FULL, status: "unavailable" }, tools: GMAIL_WRITES, codes: ["account_unavailable"], says: /warden google check personal/ },
  { name: "read scopes only", account: { scope: READ }, tools: WRITES, codes: ["missing_calendar_scope", "missing_drive_scope", "missing_gmail_scope"], says: /warden google reconsent/ },
  { name: "Gmail read scope only", account: { scope: GMAIL_READONLY }, tools: GATED, codes: ["missing_calendar_scope", "missing_drive_scope", "missing_gmail_scope"], says: /warden google reconsent/ },
  { name: "an account with no token", account: {}, tools: GATED, codes: ["needs_reconnect", "no_token"], says: /warden google reconsent/ },
  { name: "no Google account", account: null, tools: GATED, codes: ["no_account"], says: /warden google connect <address> --id <id>/ },
] as Array<{ name: string; account: { scope?: string; status?: Status } | null; tools?: Record<string, object>; codes?: string[]; says?: RegExp }>;

describe("self-hosted Warden lists every Google tool in each account state", () => {
  it.each(STATES)("$name: the list is complete", async ({ account }) => {
    const { client } = await connect(selfHosted(account).app);
    expect(await googleTools(client)).toEqual(ALL);
  });

  it.each(STATES.filter((s) => s.tools))("$name: each call gives the existing refusal and makes no request", async ({ account, tools, codes, says }) => {
    const { app, google } = selfHosted(account);
    const { client } = await connect(app);
    for (const [name, args] of Object.entries(tools!)) {
      const r = await client.callTool({ name, arguments: args as Record<string, unknown> });
      const text = JSON.stringify(r);
      expect(text, name).toMatch(says!);
      expect(text, name).not.toMatch(/disabled|not found|Input validation/);
      if (name.startsWith("gcal_")) expect(r.isError, name).toBe(true);
      else expect(r.structuredContent, name).toMatchObject({ status: "not_available", pending: null });
    }
    const audit = JSON.stringify(app.db.prepare("SELECT * FROM audit").all());
    for (const code of codes!) expect(audit).toContain(code);
    expect(app.db.prepare("SELECT count(*) AS n FROM pending_requests").get()).toEqual({ n: 0 });
    expect(google).not.toHaveBeenCalled();
  });

  it("an open session sees no change and gets no list_changed when the account state changes", async () => {
    const { app } = selfHosted({ scope: FULL });
    const { client, changes } = await connect(app);
    for (const change of [
      () => app.emailAccounts.setStatus("personal", "needs_reconnect"), () => app.emailAccounts.setStatus("personal", "ok"),
      () => app.googleTokens.save("personal", token(GMAIL_READONLY)), () => app.googleTokens.remove("personal"), () => app.emailAccounts.remove("personal"),
    ]) {
      change();
      app.toolSet.refresh();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await googleTools(client)).toEqual(ALL);
    }
    expect(changes.count).toBe(0);
  });

  it.each(STATES)("$name: the instructions name the write tools and say what a refused call returns", async ({ account }) => {
    const { client } = await connect(selfHosted(account).app);
    const text = client.getInstructions()!;
    for (const name of Object.keys(WRITES)) expect(text, name).toContain(name);
    expect(text).not.toContain("cannot add events");
    expect(text).toContain("Warden always lists its Google Calendar, Google Drive and Gmail change tools.");
    expect(text).toContain("the call changes nothing and returns the reason");
  });
});

describe("the hosted profile lists the Google tools by scope and account state, as before", () => {
  const HOSTED_DRIVE = [...Object.keys(DRIVE_READS), ...Object.keys(DRIVE_WRITES)];
  const SCOPES = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS} ${DRIVE_READONLY}`;
  it.each([
    { name: "all scopes", scope: SCOPES, status: "ok", tools: [...CALENDAR_READS, "gcal_create_event", ...HOSTED_DRIVE] },
    { name: "read-only Calendar and no Drive", scope: `${GMAIL_READONLY} ${CALENDAR_READONLY}`, status: "ok", tools: CALENDAR_READS },
    { name: "needs_reconnect", scope: SCOPES, status: "needs_reconnect", tools: CALENDAR_READS },
    { name: "no token", scope: null, status: "ok", tools: CALENDAR_READS },
  ] as Array<{ name: string; scope: string | null; status: Status; tools: string[] }>)("$name", async ({ scope, status, tools }) => {
    const { app } = hostedApp({ scope });
    cleanup.push(() => app.close());
    app.emailAccounts.setStatus("work", status);
    app.toolSet.refresh();
    const { client } = await connect(app, "agent-one");
    expect(await googleTools(client)).toEqual([...tools].sort());
    expect(client.getInstructions()).not.toContain("always lists");
    expect(client.getInstructions()!.includes("gcal_create_event")).toBe(tools.includes("gcal_create_event"));
    expect(client.getInstructions()!.includes("gdrive_search")).toBe(tools.includes("gdrive_search"));
  });

  it("an open session loses the tools with the Google access, gets them back, and hears of each change", async () => {
    const { app } = hostedApp({ scope: SCOPES });
    cleanup.push(() => app.close());
    const { client, changes } = await connect(app, "agent-one");
    const all = [...CALENDAR_READS, "gcal_create_event", ...HOSTED_DRIVE].sort();
    expect(await googleTools(client)).toEqual(all);
    app.emailAccounts.setStatus("work", "needs_reconnect");
    app.toolSet.refresh();
    await vi.waitFor(() => expect(changes.count).toBe(1));
    expect(await googleTools(client)).toEqual(CALENDAR_READS);
    app.emailAccounts.setStatus("work", "ok");
    app.toolSet.refresh();
    await vi.waitFor(() => expect(changes.count).toBe(2));
    expect(await googleTools(client)).toEqual(all);
  });
});
