import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeDriveApi } from "../helpers/fake-drive.js";

/** self-hosted Warden always lists the Drive tools. The CLI changes the token files in another process. */
const DRIVE_TOOLS = ["gdrive_copy_file", "gdrive_create_file", "gdrive_get_file", "gdrive_list_folder", "gdrive_move_file", "gdrive_read_file", "gdrive_restore_file", "gdrive_search", "gdrive_share_file", "gdrive_trash_file", "gdrive_update_file", "gdrive_upload_file"];
const token = (scope: string) => ({ access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope });

let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
let agentToken: string;
const clients: Client[] = [];

beforeEach(async () => {
  app = makeApp({}, undefined, { driveApiFor: () => new FakeDriveApi(), toolSetPollMs: 50 });
  agentToken = app.agents.add("client-bot").token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
  app.close();
});

async function connect() {
  const client = new Client({ name: "t", version: "1" });
  const changes = { count: 0 };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes.count++; });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${agentToken}` } } }));
  clients.push(client);
  return { client, changes };
}
const driveTools = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("gdrive_")).sort();
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
const search = (client: Client) => client.callTool({ name: "gdrive_search", arguments: { purpose: "A fictional test" } });

it("lists every Drive tool before a Google account exists, after the connect and after the disconnect, and sends nothing", async () => {
  const { client, changes } = await connect();
  expect(await driveTools(client)).toEqual(DRIVE_TOOLS);

  // Connect: the CLI adds the account and stores a token with the Drive scopes.
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", token(`${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}`));
  await settle();
  expect(await driveTools(client)).toEqual(DRIVE_TOOLS);

  // Disconnect: the token file goes.
  app.googleTokens.remove("work");
  await settle();
  expect(await driveTools(client)).toEqual(DRIVE_TOOLS);
  expect(changes.count).toBe(0);
});

it("keeps the Drive tools when a token loses its Drive scopes, and a call names the command for the owner", async () => {
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", token(`${GMAIL_READONLY} ${DRIVE_READONLY}`));
  const { client, changes } = await connect();
  app.googleTokens.save("work", token(GMAIL_READONLY));
  await settle();
  expect(await driveTools(client)).toEqual(DRIVE_TOOLS);
  expect(changes.count).toBe(0);
  expect((await search(client)).structuredContent).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("warden google reconsent work") });
});

it("keeps the Drive tools when the account needs a new sign-in, and a call works again when it is fixed", async () => {
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", token(`${GMAIL_READONLY} ${DRIVE_READONLY}`));
  app.rules.setOwnerRule("client-bot", "gdrive:*", "allow", "*");
  const { client, changes } = await connect();
  app.emailAccounts.setStatus("work", "needs_reconnect");
  await settle();
  expect(await driveTools(client)).toEqual(DRIVE_TOOLS);
  expect((await search(client)).structuredContent).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("warden google reconsent work") });
  app.emailAccounts.setStatus("work", "ok");
  expect((await search(client)).structuredContent).toMatchObject({ status: "ok", account: "work" });
  expect(changes.count).toBe(0);
});

it("sends nothing when the token file changes but the tool set stays the same", async () => {
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", token(`${GMAIL_READONLY} ${DRIVE_READONLY}`));
  const { changes } = await connect();
  app.googleTokens.save("work", token(`${GMAIL_READONLY} ${DRIVE_READONLY}`)); // a token refresh rewrites the file
  await settle();
  expect(changes.count).toBe(0);
});
