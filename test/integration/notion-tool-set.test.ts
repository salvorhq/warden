import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startHttp } from "../../src/http.js";
import { NotionVault, type NotionCredentials } from "../../src/notion/credentials.js";
import { makeApp, testConfig } from "../helpers.js";

/** Notion tools appear and disappear with the files that `warden connect notion` writes. */
const pin = (...names: string[]) => ({ all: "fictional-all", tools: Object.fromEntries(names.map((n) => [n, "fictional-hash"])) });
/** Fictional credentials only. */
const creds = (fingerprint: NotionCredentials["fingerprint"]): NotionCredentials => ({
  resource: "https://mcp.example/mcp",
  server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
  client: { client_id: "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
  tokens: { access_token: "FICTIONAL-ACCESS", refresh_token: "FICTIONAL-REFRESH", expires_at: Date.now() + 3_600_000 },
  fingerprint, workspace: { id: "ws-fictional", name: "Fictional workspace" }, review: null,
});

let dir: string;
/** The CLI runs in another process. It has its own vault on the same folder. */
let cli: NotionVault;
let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
const clients: Client[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "warden-notion-toolset-"));
  cli = new NotionVault(dir);
  app = makeApp({}, undefined, { notionHome: dir, toolSetPollMs: 50 });
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
  app.close();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(mode: "client" | "owner" | "native" = "client") {
  const token = app.agents.add(`bot-${mode}-${clients.length}`, { approvalMode: mode }).token;
  const client = new Client({ name: "t", version: "1" });
  const changes = { count: 0 };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes.count++; });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return { client, changes };
}
const notionTools = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("notion_")).sort();
const waitFor = (check: () => boolean | Promise<boolean>, timeout = 3000) => vi.waitFor(async () => { if (!await check()) throw new Error("not yet"); }, { timeout, interval: 20 });
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
const args = { id: "0".repeat(28) + "0001", purpose: "A fictional test" };

it("sends tools/list_changed when the Notion tools appear and when they disappear", async () => {
  const { client, changes } = await connect();
  expect(await notionTools(client)).toEqual([]);
  expect((await client.callTool({ name: "notion_fetch", arguments: args })).isError).toBe(true);

  cli.save(creds(pin("notion-search", "notion-fetch", "notion-update-page")));
  await waitFor(() => changes.count === 1);
  expect(await notionTools(client)).toEqual(["notion_fetch", "notion_search", "notion_update_page"]);

  cli.remove();
  await waitFor(() => changes.count === 2);
  expect(await notionTools(client)).toEqual([]);
  expect((await client.callTool({ name: "notion_fetch", arguments: args })).isError).toBe(true);
});

it("sends the notification when a new pin adds or removes single tools", async () => {
  cli.save(creds(pin("notion-search", "notion-fetch")));
  const { client, changes } = await connect();
  expect(await notionTools(client)).toEqual(["notion_fetch", "notion_search"]);

  cli.pin(pin("notion-search", "notion-fetch", "notion-create-comment"));
  await waitFor(() => changes.count === 1);
  expect(await notionTools(client)).toEqual(["notion_create_comment", "notion_fetch", "notion_search"]);

  cli.pin(pin("notion-search"));
  await waitFor(() => changes.count === 2);
  expect(await notionTools(client)).toEqual(["notion_search"]);
});

it("hides the tools until the tool list is pinned, and never offers an unknown upstream tool", async () => {
  cli.save(creds(null));
  const { client, changes } = await connect();
  expect(await notionTools(client)).toEqual([]);
  cli.pin(pin("notion-search", "notion-get-self", "notion-some-new-tool"));
  await waitFor(() => changes.count === 1);
  expect(await notionTools(client)).toEqual(["notion_search"]);
});

it("notifies every agent mode, and sends nothing for a token refresh", async () => {
  cli.save(creds(pin("notion-search")));
  const sessions = await Promise.all((["client", "owner", "native"] as const).map(connect));
  cli.invalidate(); // a token refresh rewrites the file
  cli.save(creds(pin("notion-search")));
  await settle();
  for (const { changes } of sessions) expect(changes.count).toBe(0);

  cli.remove();
  for (const { client, changes } of sessions) {
    await waitFor(() => changes.count === 1);
    expect(await notionTools(client)).toEqual([]);
  }
});
