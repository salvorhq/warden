import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";
import { MemorySource } from "../helpers/fake-granola.js";

let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
const clients: Client[] = [];
const tokens: Record<string, string> = {};

beforeEach(async () => {
  app = makeApp({}, undefined, { granolaSource: new MemorySource() });
  tokens.bot = app.agents.add("bot").token;
  tokens.owner = app.agents.add("owner-bot", { approvalMode: "owner" }).token;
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
  expect(r.isError).not.toBe(true);
  return r.structuredContent as Record<string, any>;
};

it("offers exactly the five Granola tools, never switch_workspace or sign_out", async () => {
  const names = (await (await connect("bot")).listTools()).tools.map((t) => t.name);
  expect(names.filter((n) => n.startsWith("granola_")).sort()).toEqual(["granola_ask", "granola_get_meeting", "granola_get_transcript", "granola_list_folders", "granola_list_meetings"]);
  expect(names).not.toContain("switch_workspace");
  expect(names).not.toContain("sign_out");
  for (const tool of (await (await connect("bot")).listTools()).tools.filter((t) => t.name.startsWith("granola_"))) {
    expect(tool.description).toMatch(/untrusted/i);
  }
});

it("hides the tools until Granola is connected", async () => {
  const bare = makeApp();
  bare.agents.add("x");
  expect(bare.granolaEnabled()).toBe(false);
});

it("asks through a form with plain words, then returns the notes", async () => {
  let shown = "";
  const client = await connect("bot", (message, properties) => {
    shown = message + JSON.stringify(properties);
    return Object.fromEntries(Object.keys(properties).map((k) => [k, "allow_once"]));
  });
  const r = await call(client, "granola_get_meeting", { ids: ["m-team-1"], purpose: "A fictional status update" });
  expect(r).toMatchObject({ status: "ok", source: "granola", untrusted: true, meetings: [{ title: "Q3 planning", notes: "Roadmap agreed for Q3." }], pending: null });
  expect(shown).toContain("Q3 planning");
  expect(shown).toContain("Ana Example");
  expect(shown).not.toMatch(/m-team-1|f-team/);
  expect(r.meetings[0]).not.toHaveProperty("private_notes");
});

it("keeps granola_ask off by default", async () => {
  const r = await call(await connect("bot"), "granola_ask", { question: "What did we decide?", purpose: "A fictional status update" });
  expect(r).toMatchObject({ status: "not_available", answer: null });
});

it("finishes an owner-approved request through check_request", async () => {
  const client = await connect("owner");
  const first = await call(client, "granola_get_transcript", { id: "m-board-3", purpose: "A fictional status update" });
  expect(first.pending.request_id).toMatch(/^req_/);
  app.owner.decide(first.pending.request_id, "allow_once");
  const done = await call(client, "check_request", { request_id: first.pending.request_id });
  expect(done).toMatchObject({ status: "ok", source: "granola", meetings: [{ id: "m-board-3", transcript: "Cy: Slides first." }], pending: null });
});

it("rejects a bad meeting id and a bad date at the tool boundary", async () => {
  const client = await connect("bot");
  expect((await client.callTool({ name: "granola_get_meeting", arguments: { ids: ["../x"], purpose: "p" } })).isError).toBe(true);
  expect((await client.callTool({ name: "granola_list_meetings", arguments: { since: "yesterday-ish", purpose: "p" } })).isError).toBe(true);
});
