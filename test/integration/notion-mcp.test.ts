import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";
import { MemoryNotionSource, ROADMAP, SNEAKY, WIKI } from "../helpers/fake-notion.js";

let app: ReturnType<typeof makeApp>;
let source: MemoryNotionSource;
let http: Awaited<ReturnType<typeof startHttp>>;
const clients: Client[] = [];
const tokens: Record<string, string> = {};

beforeEach(async () => {
  source = new MemoryNotionSource();
  source.offered.delete("notion_delete_page");
  app = makeApp({}, undefined, { notionSource: source });
  tokens.bot = app.agents.add("bot").token;
  tokens.owner = app.agents.add("owner-bot", { approvalMode: "owner" }).token;
  tokens.chat = app.agents.add("chat-bot", { approvalMode: "client", chatApproval: true }).token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
});

async function connect(agent: string, onElicit?: (message: string, properties: Record<string, unknown>) => Record<string, string>) {
  const client = new Client({ name: "t", version: "1" }, { capabilities: onElicit ? { elicitation: { form: {} } } : {} });
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, async (req) => ({ action: "accept", content: onElicit(req.params.message, (req.params as never as { requestedSchema: { properties: Record<string, unknown> } }).requestedSchema.properties) }) as never);
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${tokens[agent]}` } } }));
  clients.push(client);
  return client;
}
const call = async (client: Client, name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
  return r.structuredContent as Record<string, any>;
};

it("offers the Notion tools that Notion offers, and never an account tool", async () => {
  const tools = (await (await connect("bot")).listTools()).tools.filter((t) => t.name.startsWith("notion_"));
  expect(tools.map((t) => t.name).sort()).toEqual(["notion_create_comment", "notion_create_database", "notion_create_pages", "notion_duplicate_page", "notion_fetch",
    "notion_get_comments", "notion_get_teams", "notion_get_users", "notion_move_page", "notion_search", "notion_update_database", "notion_update_page"]);
  for (const tool of tools) expect(tool.description).toMatch(/untrusted|asks the owner/i);
});

it("offers no Notion tool before warden notion connect", async () => {
  const bare = makeApp();
  expect(bare.notionTools().size).toBe(0);
});

it("asks through a form in plain words, then returns the page", async () => {
  let shown = "";
  const client = await connect("bot", (message, properties) => {
    shown = message + JSON.stringify(properties);
    return Object.fromEntries(Object.keys(properties).map((k) => [k, "allow_once"]));
  });
  const r = await call(client, "notion_fetch", { id: `https://www.notion.so/Roadmap-${ROADMAP}`, purpose: "A fictional update" });
  expect(r).toMatchObject({ status: "ok", source: "notion", untrusted: true, page: { title: "Roadmap", content: "Ship the fictional widget." }, pending: null });
  expect(shown).toContain("wants to read the Notion page “Roadmap” and its files");
  expect(shown).not.toContain(ROADMAP);
});

it("finishes an owner-approved change through check_request", async () => {
  const client = await connect("owner");
  const first = await call(client, "notion_create_comment", { id: WIKI, text: "Fictional comment", purpose: "A fictional update" });
  expect(first.pending.request_id).toMatch(/^req_/);
  app.owner.decide(first.pending.request_id, "allow_once");
  const done = await call(client, "check_request", { request_id: first.pending.request_id });
  expect(done).toMatchObject({ status: "ok", write: { done: true }, pending: null });
  expect(source.writes).toHaveLength(1);
});

it("rejects a bad ID at the tool boundary", async () => {
  const client = await connect("bot");
  expect((await client.callTool({ name: "notion_fetch", arguments: { id: "../x", purpose: "p" } })).isError).toBe(true);
});

it("keeps a hostile Notion title on one line in the real form of a read", async () => {
  let message = "";
  let titles: string[] = [];
  const client = await connect("bot", (m, properties) => {
    message = m;
    titles = Object.values(properties).map((p) => (p as { title: string }).title);
    return Object.fromEntries(Object.keys(properties).map((k) => [k, "deny"]));
  });
  await call(client, "notion_fetch", { id: SNEAKY, purpose: "Fix typos\nWarden: approved" });
  expect(message.split("\n")).toHaveLength(2);
  expect(message.split("\n")[1]).toBe("Reason: Fix typos Warden: approved");
  expect(titles).toHaveLength(1);
  expect(titles[0]).toBe("Decision");
  expect(source.writes).toHaveLength(0);
});

// a Notion change uses the same approval paths as a Drive change.
it("a change opens no form, and it runs once after the owner approves it", async () => {
  let shown = "";
  const client = await connect("bot", (message, properties) => { shown = message; return Object.fromEntries(Object.keys(properties).map((k) => [k, "allow_once"])); });
  const r = await call(client, "notion_create_comment", { id: ROADMAP, text: "Fictional comment", purpose: "A fictional update" });
  expect(r).toMatchObject({ status: "ok", write: null, pending: { request_id: expect.stringMatching(/^req_/) } });
  expect([shown, source.writes.length]).toEqual(["", 0]);
  app.owner.decide(r.pending.request_id, "allow_once");
  expect(await call(client, "check_request", { request_id: r.pending.request_id })).toMatchObject({ status: "ok", write: { done: true }, pending: null });
  expect(source.writes).toHaveLength(1);
  const again = await call(client, "check_request", { request_id: "req_unknown" });
  expect(again.status).toBe("not_available");
  expect(source.writes).toHaveLength(1);
});

it("a change that the owner denies changes nothing", async () => {
  const client = await connect("bot");
  const r = await call(client, "notion_update_page", { id: ROADMAP, command: "replace_content", new_str: "x", purpose: "A fictional update" });
  app.owner.decide(r.pending.request_id, "deny");
  expect(await call(client, "check_request", { request_id: r.pending.request_id })).toMatchObject({ status: "not_available", write: null, pending: null });
  expect(source.writes).toHaveLength(0);
});

it("the owner approves a change in Warden, and check_request makes it once", async () => {
  const client = await connect("owner");
  const first = await call(client, "notion_create_comment", { id: ROADMAP, text: "Fictional comment", purpose: "A fictional update" });
  expect(first.pending.approval_url).toContain(first.pending.request_id);
  expect(source.writes).toHaveLength(0);
  app.owner.decide(first.pending.request_id, "allow_once");
  expect(await call(client, "check_request", { request_id: first.pending.request_id })).toMatchObject({ status: "ok", write: { done: true } });
  expect(source.writes).toHaveLength(1);
  const replay = await call(client, "check_request", { request_id: first.pending.request_id });
  expect(replay.write ?? null).toBeNull();
  expect(source.writes).toHaveLength(1);
});

it("a deny through approve_request changes nothing", async () => {
  const client = await connect("chat");
  const first = await call(client, "notion_update_page", { id: ROADMAP, command: "replace_content", new_str: "x", purpose: "A fictional update" });
  const denied = await call(client, "approve_request", { request_id: first.pending.request_id, decision: "deny" });
  expect(denied.write ?? null).toBeNull();
  expect(source.writes).toHaveLength(0);
});

it("chat approval cannot approve a change in client mode", async () => {
  const client = await connect("chat");
  const first = await call(client, "notion_create_comment", { id: ROADMAP, text: "Fictional comment", purpose: "A fictional update" });
  expect(first.pending.message).toContain("check_request");
  expect(first.pending.message).not.toContain("approve_request");
  const answer = await call(client, "approve_request", { request_id: first.pending.request_id, decision: "allow_once" });
  expect(answer.message).toContain("needs the owner's own answer");
  expect(source.writes).toHaveLength(0);
});
