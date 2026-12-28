import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GMAIL_MODIFY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { startHttp } from "../../src/http.js";
import { runStdioRelay } from "../../src/mcp/stdio-relay.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeMailbox } from "../helpers/fake-gmail-write.js";

/** HAR-125: the transport retries of the incident, over HTTP: copies in other sessions, a lost answer, and a retry through another relay. */
const DRAFT = { to: ["kim@partner.example"], subject: "Fictional", body: "Text", purpose: "A fictional change" };
type Reply = { written: boolean; message: string | null; pending: { request_id: string } | null };
const cleanup: Array<() => unknown> = [];
let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
let mail: FakeMailbox;
let token: string;

beforeEach(async () => {
  mail = new FakeMailbox();
  app = makeApp({}, undefined, { googleFetch: mail.fetch });
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000, scope: `${GMAIL_READONLY} ${GMAIL_MODIFY}` });
  token = app.agents.add("bot").token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const end of cleanup.splice(0).reverse()) await end();
  await http.close();
  app.close();
});

async function session() {
  const client = new Client({ name: "direct", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanup.push(() => client.close());
  return client;
}
async function relay(url: string) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const done = runStdioRelay({ local: b, url: new URL(url), token, log: () => undefined, reconnect: { initialMs: 50, maxMs: 100 } });
  const client = new Client({ name: "relayed", version: "1" });
  cleanup.push(async () => { await client.close(); await done; });
  await client.connect(a);
  return client;
}
const draft = async (client: Client, over: object = {}) => (await client.callTool({ name: "gmail_create_draft", arguments: { ...DRAFT, ...over } })).structuredContent as unknown as Reply;

/** A network path that brings each tools/call to Warden and loses the answer. */
async function lossyPath() {
  const calls = { count: 0 };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !["host", "connection", "content-length", "transfer-encoding"].includes(name))) as Record<string, string>;
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    const answer = await fetch(http.urls[0]!, { method: req.method!, headers, ...(body.length ? { body } : {}) });
    const text = await answer.text();
    if (body.includes('"tools/call"')) { calls.count++; req.socket.destroy(); return; }
    const session = answer.headers.get("mcp-session-id");
    res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "text/plain", ...(session ? { "mcp-session-id": session } : {}) }).end(text);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, calls };
}

it("copies at the same time in separate sessions get one request, and the approval makes one write", async () => {
  const clients = await Promise.all([session(), session(), relay(http.urls[0]!)]);
  const ids = (await Promise.all(clients.map((c) => draft(c)))).map((r) => r.pending!.request_id);
  expect(new Set(ids).size).toBe(1);
  expect(app.owner.list()).toHaveLength(1);
  app.owner.decide(ids[0]!, "allow_once");
  const answers = await Promise.all(clients.map((c) => draft(c)));
  expect(answers.filter((r) => r.written)).toHaveLength(1);
  expect([mail.writes.length, app.owner.list().length]).toEqual([1, 0]);
});

it("copies at the same time in separate sessions make one write under a rule", async () => {
  app.rules.setOwnerRule("*", "email:work:*", "allow", "create");
  const clients = await Promise.all([session(), session(), relay(http.urls[0]!)]);
  const answers = await Promise.all(clients.map((c) => draft(c)));
  expect(answers.filter((r) => r.written)).toHaveLength(1);
  expect(mail.writes).toHaveLength(1);
});

it.each([["the owner must answer", false], ["a rule allows the change", true]])("a lost answer and a retry through another relay, when %s", async (_name, rule) => {
  if (rule) app.rules.setOwnerRule("*", "email:work:*", "allow", "create");
  const path = await lossyPath();
  const failed = await draft(await relay(path.url)).catch((error: Error) => error);
  expect(String(failed)).toContain("The call can have run");
  // The relay sent the call one time only.
  expect(path.calls.count).toBe(1);
  const retry = await relay(http.urls[0]!);
  const second = await draft(retry);
  if (!rule) {
    const [request, ...more] = app.owner.list();
    expect([second.pending!.request_id, more]).toEqual([request!.id, []]);
    app.owner.decide(request!.id, "allow_once");
    await retry.callTool({ name: "check_request", arguments: { request_id: request!.id } });
  }
  expect(await draft(retry)).toMatchObject({ written: false, pending: null, message: expect.stringContaining("already done") });
  await vi.waitFor(() => expect(mail.writes).toHaveLength(1));
  expect(app.owner.list()).toEqual([]);
});
