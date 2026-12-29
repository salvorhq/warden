import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GranolaVault } from "../src/granola/credentials.js";
import { startHttp } from "../src/http.js";
import { relayUrl, runStdioRelay } from "../src/mcp/stdio-relay.js";
import { runCli } from "../src/cli.js";
import { makeApp, testConfig } from "./helpers.js";
import { MemorySource } from "./helpers/fake-granola.js";

/** The stdio relay for a remote self-hosted Warden, against the real HTTP listener. All data is synthetic. */
const PIN = { all: "fictional-all", tools: { search_meetings: "fictional-hash" } };
const cleanup: Array<() => unknown> = [];
let dir: string;
let cli: GranolaVault;
let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
let token: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "warden-relay-"));
  cli = new GranolaVault(dir);
  app = makeApp({}, undefined, { granolaSource: new MemorySource(), granolaHome: dir, toolSetPollMs: 50 });
  token = app.agents.add("bot").token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const end of cleanup.splice(0).reverse()) await end();
  await http.close();
  app.close();
  rmSync(dir, { recursive: true, force: true });
});
const connectGranola = () => cli.save({
  resource: "https://mcp.example/mcp",
  server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
  client: { client_id: "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
  tokens: { access_token: "FICTIONAL-ACCESS", refresh_token: "FICTIONAL-REFRESH", expires_at: Date.now() + 3_600_000 }, fingerprint: PIN,
});
/** The same address, with no session of before. */
const restart = async () => {
  const [port] = http.ports;
  await http.close();
  http = await startHttp(app, testConfig(), { port });
};
async function connect(secret = token) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const log: string[] = [];
  const done = runStdioRelay({ local: b, url: new URL(http.urls[0]!), token: secret, log: (line) => log.push(line), reconnect: { initialMs: 50, maxMs: 100 } });
  const client = new Client({ name: "t", version: "1" });
  const changes = { count: 0 };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes.count++; });
  cleanup.push(async () => { await client.close(); await done; });
  await client.connect(a);
  return { client, changes, log, done };
}
const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name);
const check = (client: Client) => client.callTool({ name: "check_request", arguments: { request_id: "req_none" } });

it("passes a changed tool list on from the GET stream, with no request of the client", async () => {
  const { client, changes } = await connect();
  expect(await names(client)).not.toContain("granola_ask");
  // A fresh client gets no needless notification, although the relay sent a ping first.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(changes.count).toBe(0);
  connectGranola();
  await vi.waitFor(() => expect(changes.count).toBe(1), { timeout: 10_000 });
  expect(await names(client)).toContain("granola_ask");
});

it("starts a new session after a restart, answers the call, and tells the client about the list", async () => {
  const { client, changes, log } = await connect();
  await names(client);
  await restart();
  expect((await check(client)).structuredContent).toMatchObject({ status: "not_available" });
  expect(changes.count).toBeGreaterThanOrEqual(1);
  expect(log.join()).toContain("new session");
  expect(app.audit.tail(10).filter((row) => row.entry.tool === "check_request")).toHaveLength(1);
});

it("finds a restart also when the client sends nothing", async () => {
  const { client, changes } = await connect();
  await names(client);
  await restart();
  await vi.waitFor(() => expect(changes.count).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
  expect(await names(client)).toContain("ask");
});

it("calls that find the restart together share one new session, and each one runs one time", async () => {
  const { client, log } = await connect();
  await names(client);
  await restart();
  await Promise.all([check(client), check(client), check(client)]);
  expect(log.filter((line) => line.includes("new session"))).toHaveLength(1);
  expect(app.audit.tail(10).filter((row) => row.entry.tool === "check_request")).toHaveLength(3);
});

it("a refused token and a stopped Warden give an error, and never the token", async () => {
  const wrong = `wdn_${"x".repeat(43)}`;
  const failed = await connect(wrong).catch((error: Error) => error);
  expect(String(failed)).toMatch(/does not accept the token/);
  expect(String(failed)).not.toContain(wrong);
  const { client, log } = await connect();
  await http.close();
  const error = await check(client).catch((e: Error) => e);
  expect(String(error)).toMatch(/cannot be reached now/);
  expect(log.join()).not.toContain(token);
});

it("ends its session when the client closes", async () => {
  const { client, done } = await connect();
  await names(client);
  expect(app.toolSet.stats.listeners).toBe(1);
  await client.close();
  await done;
  await vi.waitFor(() => expect(app.toolSet.stats.listeners).toBe(0));
});

/** A server that is not Warden. `answer` can redirect; else it speaks the least MCP that the relay needs. */
async function stub(answer: (req: IncomingMessage, body: { id?: unknown; method?: string }, res: ServerResponse) => boolean) {
  const seen: Array<{ url: string; method: string; auth: string | undefined; id: unknown; rpc: string | undefined; session: unknown }> = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const body = text ? JSON.parse(text) as { id?: unknown; method?: string } : {};
    seen.push({ url: req.url!, method: req.method!, auth: req.headers.authorization, id: body.id, rpc: body.method, session: req.headers["mcp-session-id"] });
    if (answer(req, body, res)) return;
    if (req.method !== "POST") { res.writeHead(req.method === "GET" ? 405 : 200).end(); return; }
    if (body.id === undefined) { res.writeHead(202).end(); return; }
    const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } : body.method === "tools/call" ? { content: [] } : {};
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, url, start: (restartMs?: number) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const stop = new AbortController();
    const got: Array<{ id?: unknown }> = [];
    a.onmessage = (message) => { got.push(message as { id?: unknown }); };
    const done = runStdioRelay({ local: b, url: new URL(`${url}/mcp`), token, log: () => undefined, reconnect: { initialMs: 20, maxMs: 40 }, ...(restartMs === undefined ? {} : { restartMs }) }, stop.signal);
    cleanup.push(() => { stop.abort(); return done; });
    return { a, got, stop: () => { stop.abort(); return done; } };
  } };
}
const INIT = { jsonrpc: "2.0" as const, id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } };

it.each([
  ["a POST of a call, to the same origin", "tools/call", 307, "same"], ["a POST of a call, to another origin", "tools/call", 308, "other"],
  ["a POST of a ping", "ping", 307, "same"], ["the GET stream, to the same origin", "GET", 302, "same"], ["the GET stream, to another origin", "GET", 307, "other"],
  ["the end of the session, to the same origin", "DELETE", 307, "same"], ["the end of the session, to another origin", "DELETE", 307, "other"],
] as const)("never follows a redirect of %s", async (_name, on, status, where) => {
  const other = await stub(() => false);
  const target = () => `${where === "same" ? "" : other.url}/elsewhere`;
  const warden = await stub((req, body, res) => {
    if (req.url !== "/mcp" || req.method !== on && body.method !== on) return false;
    res.writeHead(status, { location: target() }).end();
    return true;
  });
  const { a, got, stop } = warden.start();
  await a.send(INIT);
  await vi.waitFor(() => expect(got).toHaveLength(1));
  await a.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await a.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(got.some((m) => m.id === 1)).toBe(true), { timeout: 5_000 });
  await vi.waitFor(() => expect(warden.seen.some((r) => r.method === "GET")).toBe(true));
  await stop();
  // The request that got the redirect was there, with the token, and nothing went to its target.
  expect(warden.seen.some((r) => (r.method === on || r.rpc === on) && r.auth === `Bearer ${token}`)).toBe(true);
  expect(warden.seen.filter((r) => r.url !== "/mcp")).toEqual([]);
  expect(other.seen).toEqual([]);
  if (on === "tools/call") {
    expect(warden.seen.filter((r) => r.rpc === on)).toHaveLength(1);
    expect(got.find((m) => m.id === 1)).toMatchObject({ error: { message: expect.stringContaining("The call can have run") } });
  }
});

it("each ping has its own ID, and the client gets its answer for every ID that it chose", async () => {
  const warden = await stub(() => false);
  const { a, got } = warden.start();
  await a.send(INIT);
  await vi.waitFor(() => expect(got).toHaveLength(1));
  const ids = ["warden-relay-ping", "warden-relay-initialize", 1, "1", 2];
  await Promise.all(ids.map((id) => a.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "x", arguments: {} } })));
  await vi.waitFor(() => expect(got).toHaveLength(1 + ids.length));
  expect(new Set(got.map((m) => m.id))).toEqual(new Set([0, ...ids]));
  const pings = warden.seen.filter((r) => r.rpc === "ping").map((r) => r.id);
  expect(new Set(pings).size).toBe(ids.length);
  for (const id of pings) expect(ids).not.toContain(id);
});

it.each(["initialize", "notifications/initialized"])("a new session that hangs at %s stops at the time limit, and the next one works", async (step) => {
  // The server forgets the first session and then never answers one request of the second one.
  let forget = false;
  let hang = true;
  const warden = await stub((_req, body, res) => {
    if (forget && body.method === "ping") { forget = false; res.writeHead(404).end(); return true; }
    if (hang && warden.seen.filter((r) => r.rpc === step).length === 2 && body.method === step) { hang = false; return true; }
    return false;
  });
  const { a, got } = warden.start(100);
  await a.send(INIT);
  await vi.waitFor(() => expect(got).toHaveLength(1));
  await a.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await vi.waitFor(() => expect(warden.seen.some((r) => r.rpc === "notifications/initialized")).toBe(true));
  forget = true;
  await a.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(got.find((m) => m.id === 1)).toMatchObject({ result: {} }), { timeout: 3_000 });
  expect(hang).toBe(false);
  expect(warden.seen.filter((r) => r.rpc === "tools/call")).toHaveLength(1);
});

it("accepts only an address that protects the token", () => {
  for (const ok of ["https://warden.example/mcp", "http://127.0.0.1:7410/mcp", "http://localhost:7410/mcp", "http://100.64.0.1:7410/mcp", "http://mac.tail.ts.net:7410/mcp"]) expect(relayUrl(ok).href).toBe(ok);
  for (const bad of [undefined, "", "warden", "http://warden.example/mcp", "http://192.168.1.2:7410/mcp", `https://a:${"FICTIONAL"}@warden.example/mcp`, "https://warden.example/mcp?token=FICTIONAL", "file:///mcp"]) {
    expect(() => relayUrl(bad)).toThrow();
    try { relayUrl(bad); } catch (error) { expect(String(error)).not.toContain("FICTIONAL"); }
  }
});

it("warden mcp stdio reads the token from the environment only, and it prints no argument", async () => {
  vi.stubEnv("WARDEN_MCP_TOKEN", "");
  cleanup.push(() => vi.unstubAllEnvs());
  const run = async (...argv: string[]) => { const err: string[] = []; const code = await runCli(["mcp", ...argv], { out: () => undefined, err: (s) => err.push(s) }); return { code, err: err.join("\n") }; };
  expect(await run("stdio", "--url", http.urls[0]!)).toEqual({ code: 1, err: "Set WARDEN_MCP_TOKEN to the token of the agent." });
  for (const argv of [["stdio", "--token", token], ["stdio", token], [token]]) {
    const r = await run(...argv);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain(token);
  }
});

it("the command speaks MCP on stdout and ends with stdin", { timeout: 30_000 }, async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "mcp", "stdio", "--url", http.urls[0]!], { env: { ...process.env, WARDEN_MCP_TOKEN: token }, stdio: ["pipe", "pipe", "pipe"] });
  cleanup.push(() => child.kill());
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
  await vi.waitFor(() => expect(out).toContain('"listChanged":true'), { timeout: 20_000 });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  await vi.waitFor(() => expect(out).toContain("check_request"), { timeout: 5_000 });
  const code = new Promise((resolve) => child.once("exit", resolve));
  child.stdin.end();
  expect(await code).toBe(0);
  for (const line of out.trim().split("\n")) expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
  expect(out + err).not.toContain(token);
});

/** Starts the relay on a server that holds each request with this method until `go()`. */
async function held(method: string, forget = false) {
  let go = () => {};
  const wait = new Promise<void>((resolve) => { go = resolve; });
  let lost = false;
  let sessions = 0;
  const warden = await stub((_req, body, res) => {
    if (forget && !lost && body.method === "ping") { lost = true; res.writeHead(404).end(); return true; }
    const n = body.method === "initialize" ? ++sessions : sessions;
    // Only the new session of a restart waits.
    if (body.method !== method || forget && n < 2) return false;
    void wait.then(() => res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s${n}` }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id,
      result: method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } } : {} })));
    return true;
  });
  const relay = warden.start();
  await relay.a.send(INIT);
  await vi.waitFor(() => expect(relay.got).toHaveLength(1));
  await relay.a.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(warden.seen.filter((r) => r.rpc === method)).toHaveLength(method === "initialize" ? 2 : 1));
  return { ...relay, warden, go, calls: () => warden.seen.filter((r) => r.rpc === "tools/call") };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

it("a call that the client cancels during the ping never goes to Warden, and the next call works", async () => {
  const { a, got, warden, go, calls } = await held("ping");
  await a.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  go();
  await settle();
  expect(calls()).toEqual([]);
  expect(warden.seen.filter((r) => r.rpc === "notifications/cancelled")).toEqual([]);
  expect(got).toHaveLength(1);
  await a.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(got.some((m) => m.id === 2)).toBe(true));
  expect(calls().map((r) => r.id)).toEqual([2]);
});

it.each(["before its status", "in its stream"])("a cancelled call ends its open ping %s", async (when) => {
  const pings = { sent: 0, open: 0 };
  const warden = await stub((_req, body, res) => {
    // Warden holds the call, so the client can cancel it also after the status of the ping.
    if (body.method === "tools/call") return true;
    if (body.method !== "ping") return false;
    pings.sent++; pings.open++;
    res.on("close", () => { pings.open--; });
    if (when === "in its stream") res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    return true;
  });
  const { a, got } = warden.start();
  await a.send(INIT);
  await a.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(warden.seen.at(-1)!.rpc).toBe(when === "in its stream" ? "tools/call" : "ping"));
  expect(pings.open).toBe(1);
  await a.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await vi.waitFor(() => expect(pings.open).toBe(0));
  await settle();
  // No new ping for a cancelled call, and no answer to it.
  expect(pings.sent).toBe(1);
  expect(got).toHaveLength(1);
});

it.each([["an error status", 503], ["a lost connection", 0]])("tries the first GET stream again after %s, with no request of the client", async (_name, status) => {
  let gets = 0;
  const warden = await stub((req, _body, res) => {
    if (req.method !== "GET") return false;
    if (++gets <= 2) { if (status) res.writeHead(status).end(); else res.destroy(); return true; }
    res.writeHead(200, { "content-type": "text/event-stream" }).write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`);
    return true;
  });
  const { a, got } = warden.start();
  await a.send(INIT);
  await a.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await vi.waitFor(() => expect(got).toContainEqual({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
  expect(gets).toBe(3);
  expect(warden.seen.filter((r) => r.method === "POST").map((r) => r.rpc)).toEqual(["initialize", "notifications/initialized"]);
});

it("a stop ends the tries of the first GET stream", async () => {
  const warden = await stub((req, _body, res) => { if (req.method !== "GET") return false; res.writeHead(503).end(); return true; });
  const { a, stop } = warden.start();
  await a.send(INIT);
  await a.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const gets = () => warden.seen.filter((r) => r.method === "GET").length;
  await vi.waitFor(() => expect(gets()).toBeGreaterThan(1));
  await stop();
  const before = gets();
  await settle();
  expect(gets()).toBe(before);
});

it("passes the cancellation of a call that is at Warden on", async () => {
  const { a, warden } = await (async () => {
    const warden = await stub((_req, body) => body.method === "tools/call");
    const relay = warden.start();
    await relay.a.send(INIT);
    await relay.a.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } });
    await vi.waitFor(() => expect(warden.seen.some((r) => r.rpc === "tools/call")).toBe(true));
    return { ...relay, warden };
  })();
  await a.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await vi.waitFor(() => expect(warden.seen.some((r) => r.rpc === "notifications/cancelled")).toBe(true));
});

it("a stop during a restart forwards no call and leaves no session open", async () => {
  const { stop, warden, go, calls } = await held("initialize", true);
  const done = stop();
  go();
  await done;
  await settle();
  expect(calls()).toEqual([]);
  // The new session was open at the server, and the relay ended it.
  expect(warden.seen.filter((r) => r.method === "DELETE").map((r) => r.session)).toContain("s2");
});

it("a stop during a restart that hangs ends soon", async () => {
  const { stop, calls } = await held("initialize", true);
  const from = Date.now();
  await stop();
  expect(Date.now() - from).toBeLessThan(5_000);
  await settle();
  expect(calls()).toEqual([]);
});

it("a late answer to a cancelled call does not reach the client, and other answers do", async () => {
  const { a, got, warden, go } = await held("tools/call");
  await a.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await vi.waitFor(() => expect(warden.seen.some((r) => r.rpc === "notifications/cancelled")).toBe(true));
  go();
  await a.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(got.some((m) => m.id === 2)).toBe(true));
  await settle();
  expect(got.map((m) => m.id)).toEqual([0, 2]);
});

it("also when the answer comes in a stream, after the POST got its status", async () => {
  let end = () => {};
  const warden = await stub((_req, body, res) => {
    if (body.method !== "tools/call") return false;
    res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    end = () => { res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [] } })}\n\n`); };
    return true;
  });
  const { a, got } = warden.start();
  await a.send(INIT);
  await a.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(warden.seen.some((r) => r.rpc === "tools/call")).toBe(true));
  await settle();
  await a.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await vi.waitFor(() => expect(warden.seen.some((r) => r.rpc === "notifications/cancelled")).toBe(true));
  end();
  await settle();
  expect(got.map((m) => m.id)).toEqual([0]);
});

it("a restart that hangs after its session started ends that session at Warden", async () => {
  let forget = false;
  let sessions = 0;
  const warden = await stub((_req, body, res) => {
    if (forget && body.method === "ping") { forget = false; res.writeHead(404).end(); return true; }
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s${++sessions}` }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } } }));
      return true;
    }
    return body.method === "notifications/initialized" && sessions === 2;
  });
  const { a, got } = warden.start(100);
  await a.send(INIT);
  await vi.waitFor(() => expect(got).toHaveLength(1));
  forget = true;
  await a.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(warden.seen.filter((r) => r.method === "DELETE").map((r) => r.session)).toEqual(["s2"]), { timeout: 3_000 });
  await vi.waitFor(() => expect(got.some((m) => m.id === 1)).toBe(true), { timeout: 3_000 });
});

/** A server that answers a call in a stream, which the test ends. The GET stream stays open. `head`: false holds the status of the call too. */
async function streams(head = true, type = "text/event-stream") {
  const calls: Array<{ id: unknown; res: ServerResponse }> = [];
  let standalone: ServerResponse | undefined;
  const warden = await stub((req, body, res) => {
    if (req.method === "GET") { standalone = res; res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders(); return true; }
    if (body.method !== "tools/call") return false;
    if (head) res.writeHead(200, { "content-type": type }).flushHeaders();
    calls.push({ id: body.id, res });
    return true;
  });
  const { a, got } = warden.start();
  await a.send(INIT);
  await a.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await vi.waitFor(() => expect(standalone).toBeDefined());
  const call = async (id: number) => { await a.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "x", arguments: {} } }); await vi.waitFor(() => expect(calls.some((c) => c.id === id)).toBe(true)); await settle(); return calls.find((c) => c.id === id)!.res; };
  const event = (message: object) => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`;
  return { a, got, calls, call, event, warden, push: (message: object) => standalone!.write(event(message)) };
}

it.each([["breaks", "text/event-stream"], ["ends", "text/event-stream"], ["ends", "Text/Event-Stream; charset=utf-8"]])("a response stream that %s with no answer gives the client an error, and the call is not sent again (6-m3, %s)", async (how, type) => {
  const { got, calls, call, event, push } = await streams(true, type);
  const first = await call(1);
  if (how === "breaks") first.destroy(); else first.end();
  await vi.waitFor(() => expect(got.find((m) => m.id === 1)).toMatchObject({ error: { message: expect.stringContaining("can have run") } }));
  // The session still works, and a late answer to the first call does not come after its error.
  push({ id: 1, result: { content: [] } });
  (await call(2)).end(event({ id: 2, result: { content: [] } }));
  await vi.waitFor(() => expect(got.find((m) => m.id === 2)).toMatchObject({ result: {} }));
  await settle(); await settle();
  expect(got.map((m) => m.id)).toEqual([0, 1, 2]);
  expect(calls.map((c) => c.id)).toEqual([1, 2]);
});

it("a late answer to a cancelled call whose send failed does not reach the client, and notifications do (6-m1)", async () => {
  const { a, got, calls, push } = await streams(false);
  await a.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } });
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await a.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await settle();
  // The POST fails before its status.
  calls[0]!.res.destroy();
  await settle();
  push({ id: 1, result: { content: [] } });
  push({ method: "notifications/tools/list_changed" });
  await vi.waitFor(() => expect(got.some((m) => (m as { method?: string }).method === "notifications/tools/list_changed")).toBe(true));
  expect(got.filter((m) => m.id !== undefined).map((m) => m.id)).toEqual([0]);
});

const callOf = (id: number) => ({ jsonrpc: "2.0" as const, id, method: "tools/call", params: { name: "x", arguments: {} } });
type Got = { id?: string | number; method?: string; params?: { requestId?: unknown } };

/** A server with a number for each session. Like Warden after a restart, each session starts its own request IDs again. */
async function sessions(take: (session: number, body: { id?: unknown; method?: string }, res: ServerResponse) => boolean) {
  let count = 0;
  let forget = false;
  const warden = await stub((req, body, res) => {
    if (forget && body.method === "ping") { forget = false; res.writeHead(404).end(); return true; }
    if (body.method !== "initialize") return take(Number(String(req.headers["mcp-session-id"]).slice(1)), body, res);
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s${++count}` }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } } }));
    return true;
  });
  const relay = warden.start();
  await relay.a.send(INIT);
  await vi.waitFor(() => expect(relay.got).toHaveLength(1));
  return { ...relay, got: relay.got as Got[], warden, forget: () => { forget = true; } };
}
/** Each call opens a form with the server ID 0, as the first request of a new Warden session. */
const forms = () => {
  const open: ServerResponse[] = [];
  const write = (res: ServerResponse, message: object) => res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`);
  return { open, write, take: (_session: number, body: { id?: unknown; method?: string }, res: ServerResponse) => {
    if (body.method !== "tools/call") return false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    write(res, { id: 0, method: "elicitation/create", params: { message: "Fictional", requestedSchema: { type: "object", properties: {} } } });
    open.push(res);
    return true;
  } };
};
const formsOf = (got: Got[]) => got.filter((m) => m.method === "elicitation/create");

it("a late answer to a form of the old session never answers a form of the new one (B1)", async () => {
  const { take } = forms();
  const { a, got, warden, forget } = await sessions(take);
  const answers = () => warden.seen.filter((r) => r.method === "POST" && r.rpc === undefined).map((r) => [r.session, r.id]);
  await a.send(callOf(1));
  await vi.waitFor(() => expect(formsOf(got)).toHaveLength(1));
  forget();
  await a.send(callOf(2));
  await vi.waitFor(() => expect(formsOf(got)).toHaveLength(2));
  const [old, now] = formsOf(got).map((m) => m.id!);
  expect(old).not.toBe(now);
  // The client learns that the old form has no use any more.
  expect(got.filter((m) => m.method === "notifications/cancelled").map((m) => m.params?.requestId)).toEqual([old]);
  const allow = (id: string | number) => a.send({ jsonrpc: "2.0", id, result: { action: "accept", content: {} } });
  await allow(old!);
  // The ID of the server itself is no way in either.
  await allow(0);
  await settle();
  expect(answers()).toEqual([]);
  await allow(now!);
  await vi.waitFor(() => expect(answers()).toEqual([["s2", 0]]));
  // One form takes one answer.
  await allow(now!);
  await settle();
  expect(answers()).toHaveLength(1);
});

it("a form answer that finds the restart itself goes to no new session (B1)", async () => {
  let gone = false;
  const { take } = forms();
  const { a, got, warden } = await sessions((session, body, res) => {
    if (gone && session === 1) { res.writeHead(404).end(); return true; }
    return take(session, body, res);
  });
  await a.send(callOf(1));
  await vi.waitFor(() => expect(formsOf(got)).toHaveLength(1));
  gone = true;
  await a.send({ jsonrpc: "2.0", id: formsOf(got)[0]!.id!, result: { action: "accept", content: {} } });
  await vi.waitFor(() => expect(got.some((m) => m.method === "notifications/tools/list_changed")).toBe(true));
  await settle();
  expect(warden.seen.filter((r) => r.method === "POST" && r.rpc === undefined).map((r) => r.session)).toEqual(["s1"]);
});

it("a cancellation of a form by Warden names the form that the client has, and a later answer goes nowhere", async () => {
  const { take, open, write } = forms();
  const { a, got, warden } = await sessions(take);
  await a.send(callOf(1));
  await vi.waitFor(() => expect(formsOf(got)).toHaveLength(1));
  const id = formsOf(got)[0]!.id!;
  write(open[0]!, { method: "notifications/cancelled", params: { requestId: 0, reason: "Fictional" } });
  await vi.waitFor(() => expect(got.filter((m) => m.method === "notifications/cancelled")).toMatchObject([{ params: { requestId: id, reason: "Fictional" } }]));
  await a.send({ jsonrpc: "2.0", id, result: { action: "accept", content: {} } });
  await settle();
  expect(warden.seen.filter((r) => r.method === "POST" && r.rpc === undefined)).toEqual([]);
});

it("a call that got its error is never sent again, also when its 404 ends later (M1)", async () => {
  const held = new Map<unknown, ServerResponse>();
  const { a, got, warden } = await sessions((session, body, res) => {
    if (session !== 1 || body.method !== "tools/call") return false;
    held.set(body.id, res);
    return true;
  });
  for (const id of [1, 2]) {
    await a.send(callOf(id));
    await vi.waitFor(() => expect(held.has(id)).toBe(true));
  }
  // The status of the second call is there, but its body is not. The first call starts the new session.
  held.get(2)!.writeHead(404).flushHeaders();
  await settle();
  held.get(1)!.writeHead(404).end();
  await vi.waitFor(() => expect(got.filter((m) => m.id !== undefined)).toHaveLength(3));
  await settle(); await settle();
  expect(got.find((m) => m.id === 1)).toMatchObject({ result: {} });
  expect(got.filter((m) => m.id === 2)).toMatchObject([{ error: { message: expect.stringContaining("can have run") } }]);
  expect(warden.seen.filter((r) => r.rpc === "tools/call").map((r) => [r.session, r.id])).toEqual([["s1", 1], ["s1", 2], ["s2", 1]]);
});

it.each([true, false])("a cancellation closes the response of its call, and of no other call (M3, status sent: %s)", async (head) => {
  const { a, got, calls, event, warden } = await streams(head);
  for (const id of [1, 2]) await a.send(callOf(id));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  await settle();
  const closed: unknown[] = [];
  for (const { id, res } of calls) res.once("close", () => closed.push(id));
  await a.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await vi.waitFor(() => expect(closed).toEqual([1]));
  // Warden heard of the cancellation first.
  expect(warden.seen.some((r) => r.rpc === "notifications/cancelled")).toBe(true);
  await settle(); await settle();
  expect(closed).toEqual([1]);
  const other = calls.find((c) => c.id === 2)!.res;
  if (!head) other.writeHead(200, { "content-type": "text/event-stream" });
  other.end(event({ id: 2, result: { content: [] } }));
  await vi.waitFor(() => expect(got.some((m) => m.id === 2)).toBe(true));
  expect(got.map((m) => m.id)).toEqual([0, 2]);
});
