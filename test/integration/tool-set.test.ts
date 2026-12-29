import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GranolaVault, type GranolaCredentials } from "../../src/granola/credentials.js";
import { startHttp } from "../../src/http.js";
import { fileStamp, ToolSet } from "../../src/mcp/tool-set.js";
import { makeApp, testConfig } from "../helpers.js";
import { MemorySource } from "../helpers/fake-granola.js";

const GRANOLA = ["granola_ask", "granola_get_meeting", "granola_get_transcript", "granola_list_folders", "granola_list_meetings"];
const PIN = { all: "fictional-all", tools: { search_meetings: "fictional-hash" } };
/** Fictional credentials only. */
const creds = (fingerprint: GranolaCredentials["fingerprint"] = PIN): GranolaCredentials => ({
  resource: "https://mcp.example/mcp",
  server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
  client: { client_id: "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
  tokens: { access_token: "FICTIONAL-ACCESS", refresh_token: "FICTIONAL-REFRESH", expires_at: Date.now() + 3_600_000 },
  fingerprint,
});

let dir: string;
/** The CLI runs in another process. It has its own vault on the same folder. */
let cli: GranolaVault;
let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
const tokens: Record<string, string> = {};
const clients: Client[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "warden-toolset-"));
  cli = new GranolaVault(dir);
  app = makeApp({}, undefined, { granolaSource: new MemorySource(), granolaHome: dir, toolSetPollMs: 50 });
  tokens.client = app.agents.add("client-bot").token;
  tokens.owner = app.agents.add("owner-bot", { approvalMode: "owner" }).token;
  tokens.chat = app.agents.add("chat-bot", { chatApproval: true }).token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
  app.close();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(agent: string) {
  const client = new Client({ name: "t", version: "1" });
  const changes = { count: 0 };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes.count++; });
  // The SDK opens the standalone GET stream in the background after initialize, so connect() can return
  // first. Until the server has that stream, it holds a tool-set change for the next tool call (by design).
  // Keep the GET response so connect() can wait for the stream, and the tests do not race it.
  let standalone: Promise<unknown> = Promise.resolve();
  const transport = new StreamableHTTPClientTransport(new URL(http.urls[0]!), {
    requestInit: { headers: { Authorization: `Bearer ${tokens[agent]}` } },
    fetch: (url, init) => {
      const response = fetch(url, init);
      if (init?.method === "GET") standalone = response;
      return response;
    },
  });
  await client.connect(transport);
  clients.push(client);
  await standalone;
  return { client, changes, end: async () => { await transport.terminateSession(); await client.close(); } };
}
const granolaTools = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("granola_")).sort();
const waitFor = (check: () => boolean | Promise<boolean>, timeout = 10_000) => vi.waitFor(async () => { if (!await check()) throw new Error("not yet"); }, { timeout, interval: 20 });
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

it("advertises tools.listChanged in initialize", async () => {
  const { client } = await connect("client");
  expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
});

it("shows the Granola tools after the CLI connects, and hides them after disconnect", async () => {
  const { client, changes } = await connect("client");
  expect(await granolaTools(client)).toEqual([]);
  expect((await client.callTool({ name: "granola_list_folders", arguments: { purpose: "A fictional test" } })).isError).toBe(true);

  cli.save(creds());
  await waitFor(() => changes.count === 1);
  expect(await granolaTools(client)).toEqual(GRANOLA);

  cli.remove();
  await waitFor(() => changes.count === 2);
  expect(await granolaTools(client)).toEqual([]);
  expect((await client.callTool({ name: "granola_list_folders", arguments: { purpose: "A fictional test" } })).isError).toBe(true);
});

it("hides the Granola tools until the tool fingerprint is pinned", async () => {
  cli.save(creds(null));
  const { client, changes } = await connect("client");
  expect(await granolaTools(client)).toEqual([]);
  cli.pin(PIN);
  await waitFor(() => changes.count === 1);
  expect(await granolaTools(client)).toEqual(GRANOLA);
});

it("starts a session with the current state", async () => {
  cli.save(creds());
  const { client, changes } = await connect("client");
  expect(await granolaTools(client)).toEqual(GRANOLA);
  await settle();
  expect(changes.count).toBe(0);
});

it("hides the tools when the credentials cannot be read", async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "credentials.enc"), "not a credentials file");
  const { client } = await connect("client");
  expect(await granolaTools(client)).toEqual([]);
});

it("notifies every agent, not only one approval path", async () => {
  const sessions = await Promise.all(["client", "owner", "chat"].map(connect));
  cli.save(creds());
  for (const { client, changes } of sessions) {
    await waitFor(() => changes.count === 1);
    expect(await granolaTools(client)).toEqual(GRANOLA);
  }
});

it("sends nothing when a file changes but the tool set stays the same", async () => {
  cli.save(creds());
  const { changes } = await connect("client");
  cli.invalidate(); // a token refresh rewrites the file
  cli.save(creds());
  await settle();
  expect(changes.count).toBe(0);
});

it("keeps one process watcher and stops it when the last session closes", async () => {
  const a = await connect("client");
  const b = await connect("owner");
  expect(app.toolSet.stats).toMatchObject({ listeners: 2, polling: true });
  await a.end();
  await waitFor(() => app.toolSet.stats.listeners === 1);
  await b.end();
  await waitFor(() => app.toolSet.stats.listeners === 0);
  expect(app.toolSet.stats).toEqual({ listeners: 0, watchers: 0, polling: false });
});

it("stops the watcher when the server shuts down", async () => {
  await connect("client");
  await connect("chat");
  expect(app.toolSet.stats.listeners).toBe(2);
  await http.close();
  expect(app.toolSet.stats).toEqual({ listeners: 0, watchers: 0, polling: false });
});

describe("a client without a standalone GET stream", () => {
  const post = async (body: unknown, sid?: string) => fetch(http.urls[0]!, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokens.client}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(sid ? { "mcp-session-id": sid, "mcp-protocol-version": LATEST_PROTOCOL_VERSION } : {}),
    },
    body: JSON.stringify(body),
  });
  const call = (sid: string, id: number) => post({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "check_request", arguments: { request_id: "req_none" } } }, sid)
    .then((r) => r.text());

  const start = async () => {
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
    const sid = init.headers.get("mcp-session-id")!;
    expect(await init.text()).toContain('"listChanged":true');
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sid);
    return sid;
  };
  const list = (sid: string, id: number) => post({ jsonrpc: "2.0", id, method: "tools/list" }, sid).then((r) => r.text());
  const ping = (sid: string, id: number) => post({ jsonrpc: "2.0", id, method: "ping" }, sid).then((r) => r.text());
  const CHANGED = "notifications/tools/list_changed";
  const change = () => { cli.save(creds()); expect(app.toolSet.check()).toBe(true); };

  it("gets the notification on the stream of its next tool call", async () => {
    const sid = await start();
    await list(sid, 10);
    expect(await call(sid, 2)).not.toContain(CHANGED);
    change();
    const next = await call(sid, 3);
    expect(next).toContain(CHANGED);
    expect(next.indexOf(CHANGED)).toBeLessThan(next.indexOf('"id":3'));
    expect(await call(sid, 4)).not.toContain(CHANGED);
  });

  it("gets it with a ping, and with a call of a tool that is gone", async () => {
    const sid = await start();
    await list(sid, 2);
    change();
    expect(await ping(sid, 3)).toContain(CHANGED);
    expect(await ping(sid, 4)).not.toContain(CHANGED);
    cli.remove();
    expect(app.toolSet.check()).toBe(true);
    const gone = await post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "granola_list_folders", arguments: { purpose: "A fictional test" } } }, sid).then((r) => r.text());
    expect(gone).toContain(CHANGED);
    expect(gone).toContain('"isError":true');
  });

  it("gets it again when the stream of the ping closed before its end", async () => {
    const sid = await start();
    await list(sid, 2);
    change();
    // The answer of the ping waits until the client is gone.
    let go = () => {};
    const gone = new Promise<void>((resolve) => { go = resolve; });
    const send = StreamableHTTPServerTransport.prototype.send;
    const spy = vi.spyOn(StreamableHTTPServerTransport.prototype, "send").mockImplementation(async function (this: StreamableHTTPServerTransport, message, options) {
      if ("result" in message && message.id === 3) await gone;
      return send.call(this, message, options);
    });
    try {
      const stop = new AbortController();
      const response = await fetch(http.urls[0]!, { method: "POST", signal: stop.signal, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
        headers: { Authorization: `Bearer ${tokens.client}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json", "mcp-session-id": sid, "mcp-protocol-version": LATEST_PROTOCOL_VERSION } });
      expect(response.status).toBe(200);
      stop.abort();
      await settle();
    } finally { go(); spy.mockRestore(); }
    expect(await call(sid, 4)).toContain(CHANGED);
    expect(await call(sid, 5)).not.toContain(CHANGED);
  });

  it("gets no notification after it read the changed list itself", async () => {
    const sid = await start();
    await list(sid, 2);
    change();
    expect(await list(sid, 3)).toContain("granola_ask");
    expect(await call(sid, 4)).not.toContain(CHANGED);
  });

  it("a new session whose client never asks for the list gets it with the first answer, and only then", async () => {
    // A relay started the session again after a restart. Its client still uses the list of the old session.
    const sid = await start();
    const first = await call(sid, 2);
    expect(first).toContain(CHANGED);
    expect(first.indexOf(CHANGED)).toBeLessThan(first.indexOf('"id":2'));
    expect(await call(sid, 3)).not.toContain(CHANGED);
  });

  it("gets a waiting notification on the GET stream when it opens one later", async () => {
    const sid = await start();
    await list(sid, 2);
    change();
    const stop = new AbortController();
    const stream = await fetch(http.urls[0]!, { signal: stop.signal, headers: { Authorization: `Bearer ${tokens.client}`, Accept: "text/event-stream", "mcp-session-id": sid, "mcp-protocol-version": LATEST_PROTOCOL_VERSION } });
    const { value } = await stream.body!.getReader().read();
    expect(new TextDecoder().decode(value)).toContain(CHANGED);
    stop.abort();
    expect(await call(sid, 3)).not.toContain(CHANGED);
  });
});

describe("ToolSet", () => {
  it("sees a change through fs.watch before the poll runs", { timeout: 15_000 }, async () => {
    mkdirSync(join(dir, "w"));
    const file = join(dir, "w", "state");
    const set = new ToolSet([{ id: "x", dir: join(dir, "w"), stamp: () => fileStamp(join(dir, "w"), ["state"]), available: () => fileStamp(join(dir, "w"), ["state"]) !== "state:-" }],
      { pollMs: 60_000, debounceMs: 20 });
    const seen: boolean[] = [];
    const stop = set.subscribe((next) => seen.push(next.x!));
    expect(set.stats.watchers).toBe(1);
    // macOS FSEvents starts asynchronously and is slow under a parallel test run.
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(file, "on");
    await waitFor(() => seen.length === 1, 10_000);
    expect(seen).toEqual([true]);
    stop();
    expect(set.stats).toEqual({ listeners: 0, watchers: 0, polling: false });
  });

  it("finds a folder that appears after the start", async () => {
    const later = join(dir, "later");
    const set = new ToolSet([{ id: "x", dir: later, stamp: () => fileStamp(later, ["state"]), available: () => fileStamp(later, ["state"]) !== "state:-" }], { pollMs: 30 });
    const seen: boolean[] = [];
    const stop = set.subscribe((next) => seen.push(next.x!));
    expect(set.stats.watchers).toBe(0);
    mkdirSync(later);
    writeFileSync(join(later, "state"), "on");
    await waitFor(() => seen.length === 1);
    stop();
  });

  it("treats a source that throws as unavailable and keeps the others", () => {
    let on = false;
    const set = new ToolSet([
      { id: "bad", dir, stamp: () => String(Math.random()), available: () => { throw new Error("broken"); } },
      { id: "ok", dir, stamp: () => String(on), available: () => on },
    ]);
    const seen: Array<Record<string, boolean>> = [];
    const stop = set.subscribe((next) => { seen.push({ ...next }); throw new Error("a listener failure stays local"); });
    on = true;
    expect(set.check()).toBe(true);
    expect(seen).toEqual([{ bad: false, ok: true }]);
    expect(set.check()).toBe(false);
    stop();
  });
});
