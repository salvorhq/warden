import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
