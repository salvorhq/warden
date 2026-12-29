import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GMAIL_MODIFY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeMailbox } from "../helpers/fake-gmail-write.js";

const WRITE_TOOLS = ["gmail_create_draft", "gmail_delete_draft", "gmail_modify_labels", "gmail_send_draft", "gmail_send_message", "gmail_trash_message", "gmail_update_draft"];
const token = (scope: string) => ({ access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope });
const SEND = { name: "gmail_send_message", arguments: { to: ["kim@partner.example"], subject: "Hi", body: "Fictional", purpose: "A fictional test" } };

let googleDir: string;
let box: FakeMailbox;
let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
let agentToken: string;
const clients: Client[] = [];

beforeEach(async () => {
  googleDir = mkdtempSync(join(tmpdir(), "warden-gmail-toolset-"));
  box = new FakeMailbox();
  app = makeApp({}, undefined, { googleFetch: box.fetch, googleHome: googleDir, toolSetPollMs: 50 });
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  agentToken = app.agents.add("client-bot", { approvalMode: "owner" }).token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
  app.close();
  rmSync(googleDir, { recursive: true, force: true });
});

async function connect() {
  const client = new Client({ name: "t", version: "1" });
  const changes = { count: 0 };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes.count++; });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${agentToken}` } } }));
  clients.push(client);
  return { client, changes };
}
const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name);
const gmailTools = async (client: Client) => (await names(client)).filter((n) => n.startsWith("gmail_")).sort();

describe("the Gmail write tools are always listed", () => {
  it("a read-only sign-in keeps its message tools, and a write call names the command for the owner", async () => {
    app.googleTokens.save("work", token(GMAIL_READONLY));
    const { client } = await connect();
    expect(await gmailTools(client)).toEqual(WRITE_TOOLS);
    expect(await names(client)).toEqual(expect.arrayContaining(["search_messages", "get_messages"]));
    expect(client.getInstructions()).toContain("gmail_send_message");
    expect((await client.callTool(SEND)).structuredContent).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("warden google reconsent work") });
    expect(box.calls).toEqual([]);
  });

  it("a scope change in an open session changes no tool and sends nothing", async () => {
    app.googleTokens.save("work", token(GMAIL_READONLY));
    const { client, changes } = await connect();
    for (const scope of [`${GMAIL_READONLY} ${GMAIL_MODIFY}`, GMAIL_READONLY]) {
      app.googleTokens.save("work", token(scope));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await gmailTools(client)).toEqual(WRITE_TOOLS);
    }
    expect(changes.count).toBe(0);
  });

  it("the MCP path keeps the tools, and a call names the command for the owner", async () => {
    app.googleTokens.save("work", token(GMAIL_MODIFY));
    const { client } = await connect();
    app.emailAccounts.setPath("work", "mcp");
    expect(await gmailTools(client)).toEqual(WRITE_TOOLS);
    expect((await client.callTool(SEND)).structuredContent).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("warden google path work api") });
    expect(box.calls).toEqual([]);
  });

  it("a call goes through the MCP schemas: request, owner approval, check_request, one email", async () => {
    app.googleTokens.save("work", token(GMAIL_MODIFY));
    const { client } = await connect();
    const first = await client.callTool(SEND);
    const waiting = first.structuredContent as { pending: { request_id: string } };
    expect(box.sends).toEqual([]);
    app.owner.decide(waiting.pending.request_id, "allow_once");
    const check = () => client.callTool({ name: "check_request", arguments: { request_id: waiting.pending.request_id } });
    expect((await check()).structuredContent).toMatchObject({ status: "ok", written: true, message_id: "new1", account: "work" });
    expect((await check()).structuredContent).toMatchObject({ status: "not_available", written: false });
    expect(box.sends).toHaveLength(1);
  });
});
