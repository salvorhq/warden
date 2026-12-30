import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeDriveApi } from "../helpers/fake-drive.js";

let app: ReturnType<typeof makeApp>;
let api: FakeDriveApi;
let http: Awaited<ReturnType<typeof startHttp>>;
const tokens: Record<string, string> = {};
const clients: Client[] = [];

beforeEach(async () => {
  api = new FakeDriveApi();
  app = makeApp({}, undefined, { driveApiFor: () => api });
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000, scope: `${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}` });
  // no access without a rule. These tests use "all of Drive, always ask", which was the default before this fix.
  app.rules.setOwnerRule("*", "gdrive:*", "ask", "*");
  tokens["form"] = app.agents.add("form-agent").token;
  tokens["owner"] = app.agents.add("owner-agent", { approvalMode: "owner" }).token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
});

async function connect(agent: string, answer?: string) {
  const client = new Client({ name: `test-${agent}`, version: "1" }, { capabilities: answer ? { elicitation: { form: {} } } : {} });
  if (answer) client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "accept", content: { query: answer } }) as never);
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${tokens[agent]}` } } }));
  clients.push(client);
  return client;
}

describe("Drive tools over MCP", () => {
  it("every tool returns output that matches its declared schema", async () => {
    const client = await connect("form", "allow_once");
    type Out = { status: string; files: Array<{ uri: string; name: string }>; content: { text: string | null } | null; written: boolean };
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: { purpose: "Prepare the budget review", ...args } });
      expect(r.isError, name).not.toBe(true);
      return r.structuredContent as Out;
    };
    // A change waits for the owner, also when the client shows forms.
    const change = async (name: string, args: Record<string, unknown>) => {
      const { pending } = await call(name, args) as Out & { pending: { request_id: string } };
      app.owner.decide(pending.request_id, "allow_once");
      const r = await client.callTool({ name: "check_request", arguments: { request_id: pending.request_id } });
      expect(r.isError, name).not.toBe(true);
      return r.structuredContent as Out;
    };
    expect((await call("gdrive_search", { query: "budget" })).files.map((f) => f.name)).toContain("Budget 2026");
    expect((await call("gdrive_list_folder", { folder: "gdrive:folder:fldFinance" })).files.map((f) => f.uri)).toEqual(["gdrive:file:docBudget", "gdrive:file:sheetTrips"]);
    expect((await call("gdrive_get_file", { file: "gdrive:file:pdfScan" })).files).toHaveLength(1);
    expect((await call("gdrive_read_file", { file: "gdrive:file:docBudget" })).content?.text).toContain("Fictional line items");
    expect((await change("gdrive_create_file", { name: "Plan", type: "document", content: "# Plan" })).written).toBe(true);
    expect((await change("gdrive_upload_file", { name: "a.pdf", mime_type: "application/pdf", data_base64: Buffer.from("%PDF").toString("base64") })).written).toBe(true);
    expect((await change("gdrive_update_file", { file: "gdrive:file:txtNotes", name: "renamed.txt" })).files[0]!.name).toBe("renamed.txt");
    expect((await change("gdrive_move_file", { file: "gdrive:file:pdfScan", folder: "gdrive:folder:fldFinance" })).written).toBe(true);
  });

  it("a filtered search carries the notice, and the output still matches the schema", async () => {
    const deny = app.rules.setOwnerRule("*", "gdrive:folder:fldPrivate", "deny", "*");
    const client = await connect("form", "allow_once");
    const r = await client.callTool({ name: "gdrive_search", arguments: { query: "notes", purpose: "Prepare the budget review" } });
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toMatchObject({ status: "ok", files: [], notice: expect.stringMatching(/filtered.*may be incomplete/) });
    const budget = { name: "gdrive_search", arguments: { query: "budget", purpose: "Prepare the budget review" } };
    // with Full Drive access, a deny rule keeps the notice on, also when this page lost no file.
    expect((await client.callTool(budget)).structuredContent).toMatchObject({ notice: expect.stringMatching(/filtered/) });
    app.rules.remove(deny.id);
    expect((await client.callTool(budget)).structuredContent).not.toHaveProperty("notice");
  });

  it("owner approval: check_request returns the Drive fields after the owner allows", async () => {
    const client = await connect("owner");
    const first = await client.callTool({ name: "gdrive_read_file", arguments: { file: "gdrive:file:docBudget", purpose: "Prepare the budget review" } });
    const pending = (first.structuredContent as { pending: { request_id: string } }).pending;
    expect(api.calls.filter((c) => c.startsWith("export"))).toEqual([]);
    app.owner.decide(pending.request_id, "allow_once");
    const done = await client.callTool({ name: "check_request", arguments: { request_id: pending.request_id } });
    expect(done.isError).not.toBe(true);
    expect(done.structuredContent).toMatchObject({ status: "ok", source: "gdrive", content: { format: "markdown" }, files: [{ name: "Budget 2026" }], items: [] });
  });

  it("says that file data is untrusted and that writes need approval", async () => {
    const client = await connect("form");
    const tools = (await client.listTools()).tools.filter((t) => t.name.startsWith("gdrive_"));
    expect(tools).toHaveLength(12);
    for (const name of ["gdrive_search", "gdrive_list_folder", "gdrive_get_file", "gdrive_read_file"]) expect(tools.find((t) => t.name === name)!.description).toMatch(/untrusted/);
    for (const name of ["gdrive_create_file", "gdrive_upload_file", "gdrive_update_file", "gdrive_move_file"]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.description).toMatch(/owner approves every change/);
      expect(tool.annotations?.readOnlyHint).toBe(false);
    }
    for (const name of ["gdrive_trash_file", "gdrive_restore_file", "gdrive_copy_file", "gdrive_share_file"]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.description).toMatch(/owner approves each/);
      expect(tool.annotations?.readOnlyHint).toBe(false);
    }
    expect(client.getInstructions()).toContain("gdrive_search");
  });
});
