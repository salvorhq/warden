import { GOOGLE_TOOLS } from "./helpers/google-tools.js";
import { request, type IncomingHttpHeaders } from "node:http";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostedAuthenticator, hostedOwnerAuth } from "../src/adapters/auth/hosted.js";
import { LocalBearerAuthenticator } from "../src/adapters/auth/local-bearer.js";
import { hashToken } from "../src/agents.js";
import { parseConfig } from "../src/config.js";
import { startHttp, type HttpOptions } from "../src/http.js";
import { SessionRegistry, type CloseReason } from "../src/mcp/sessions.js";
import { toolSchemaStats } from "../src/mcp/tools.js";
import { LOCAL_TENANT, NotCurrentError, type Authenticator, type Principal } from "../src/ports/auth.js";
import { capabilitiesOf, HOSTED, HostedOnlyError, profileFromFlag, SELF_HOSTED } from "../src/ports/profile.js";
import { validateBind } from "../src/transports/listen.js";
import { McpOriginPolicy, WebOriginPolicy } from "../src/transports/origin.js";
import { makeApp, noGoogleFetch, testConfig } from "./helpers.js";

type Http = Awaited<ReturnType<typeof startHttp>>;
const open: Http[] = [];
afterEach(async () => { for (const http of open.splice(0)) await http.close(); });

async function start(app: ReturnType<typeof makeApp>, opts: HttpOptions = {}, extra = ""): Promise<Http> {
  const http = await startHttp(app, testConfig(extra), { port: 0, ...opts });
  open.push(http);
  return http;
}

interface Reply { status: number; headers: IncomingHttpHeaders; text: string; json: () => { result?: Record<string, unknown>; error?: { message: string } } }

/** One raw HTTP request, so a test controls every header. `target` is a TCP port or a socket path. */
function send(target: number | string, o: { method?: string; path?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const where = typeof target === "number" ? { host: "127.0.0.1", port: target } : { socketPath: target };
    const req = request({ ...where, path: o.path ?? "/mcp", method: o.method ?? "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...o.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const data = text.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(data ?? text) });
      });
    });
    req.on("error", reject);
    req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
  });
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function session(target: number | string, headers: Record<string, string>): Promise<string> {
  const reply = await send(target, { headers, body: INIT });
  expect(reply.status).toBe(200);
  const id = reply.headers["mcp-session-id"] as string;
  expect(id).toBeTruthy();
  return id;
}

async function listTools(target: number | string, headers: Record<string, string>, sid: string): Promise<string[]> {
  const reply = await send(target, { headers: { ...headers, "Mcp-Session-Id": sid, "Mcp-Protocol-Version": "2025-06-18" }, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
  expect(reply.status).toBe(200);
  return (reply.json().result!.tools as Array<{ name: string }>).map((tool) => tool.name);
}

describe("the agent sign-in seam", () => {
  it("refuses a missing, a malformed and a wrong token with 401 and a Bearer challenge, as before", async () => {
    const app = makeApp();
    app.agents.add("codex");
    const http = await start(app);
    const wrong = `wdn_${"A".repeat(43)}`;
    for (const headers of [{}, { Authorization: "" }, { Authorization: "Basic abc" }, { Authorization: "Bearer " }, { Authorization: "Bearer nope" },
      { Authorization: `Bearer ${wrong}` }, { Authorization: `bearer ${wrong}` }] as Array<Record<string, string>>) {
      const reply = await send(http.ports[0]!, { headers, body: INIT });
      expect(reply.status).toBe(401);
      expect(reply.headers["www-authenticate"]).toBe("Bearer");
      expect(JSON.parse(reply.text)).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "unauthorized" }, id: null });
    }
  });

  it("accepts the agent's token and binds the session to the principal, not to the token text", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const other = app.agents.add("other").token;
    const http = await start(app);
    const sid = await session(http.ports[0]!, bearer(token));
    expect(await listTools(http.ports[0]!, bearer(token), sid)).toContain("ask");
    // Another agent cannot use the session.
    const stolen = await send(http.ports[0]!, { headers: { ...bearer(other), "Mcp-Session-Id": sid }, body: { jsonrpc: "2.0", id: 3, method: "tools/list" } });
    expect(stolen.status).toBe(403);
    expect(JSON.parse(stolen.text).error.message).toBe("session belongs to another agent");
    // A rotated token: the old one is refused, and the new one does not inherit the old session.
    const next = app.agents.rotate("codex");
    expect((await send(http.ports[0]!, { headers: { ...bearer(token), "Mcp-Session-Id": sid }, body: { jsonrpc: "2.0", id: 4, method: "tools/list" } })).status).toBe(401);
    expect((await send(http.ports[0]!, { headers: { ...bearer(next), "Mcp-Session-Id": sid }, body: { jsonrpc: "2.0", id: 5, method: "tools/list" } })).status).toBe(403);
  });

  it("the local adapter returns a principal with the token hash and no token", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const auth = new LocalBearerAuthenticator(app.agents);
    const principal = await auth.authenticate({ authorization: `Bearer ${token}` });
    expect(principal).toEqual({ tenant: LOCAL_TENANT, agentId: "codex", method: "bearer", scopes: [], binding: hashToken(token) });
    expect(JSON.stringify(principal)).not.toContain(token);
    expect(await auth.authenticate({ authorization: undefined })).toBeNull();
    expect(await auth.authenticate({ authorization: token })).toBeNull();
    expect(() => auth.assertCurrent(principal!)).not.toThrow();
    expect(() => auth.assertCurrent({ ...principal!, agentId: "other" })).toThrow(NotCurrentError);
    expect(() => auth.assertCurrent({ ...principal!, tenant: "another" })).toThrow(NotCurrentError);
    app.agents.rotate("codex");
    expect(() => auth.assertCurrent(principal!)).toThrow(NotCurrentError);
  });

  it("a tool call of a session stops when the token is rotated", async () => {
    const app = makeApp({ "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const { token } = app.agents.add("codex");
    const http = await start(app);
    const sid = await session(http.ports[0]!, bearer(token));
    const call = () => send(http.ports[0]!, { headers: { ...bearer(token), "Mcp-Session-Id": sid, "Mcp-Protocol-Version": "2025-06-18" },
      body: { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ask", arguments: { question: "When was Alex born?", purpose: "A fictional test" } } } });
    expect((await call()).status).toBe(200);
    app.agents.rotate("codex");
    expect((await call()).status).toBe(401);
  });

  it("the Authenticator is the only door: the listener asks it for every request", async () => {
    const app = makeApp();
    app.agents.add("codex");
    const seen: Array<string | undefined> = [];
    const principal: Principal = { tenant: "t1", agentId: "codex", method: "oauth", scopes: ["mcp"], binding: "grant-1" };
    let current = true;
    const fake: Authenticator = {
      challenge: "Bearer realm=\"test\"",
      authenticate: async ({ authorization }) => { seen.push(authorization); return authorization === "Bearer opaque-1" || authorization === "Bearer opaque-2" ? principal : null; },
      assertCurrent: () => { if (!current) throw new NotCurrentError(); },
    };
    const http = await start(app, { authenticator: fake });
    const refused = await send(http.ports[0]!, { headers: bearer(app.agents.rotate("codex")), body: INIT });
    expect(refused.status).toBe(401);
    expect(refused.headers["www-authenticate"]).toBe("Bearer realm=\"test\"");
    const sid = await session(http.ports[0]!, { Authorization: "Bearer opaque-1" });
    // A refreshed credential of the same grant keeps the session: the binding is the same.
    expect(await listTools(http.ports[0]!, { Authorization: "Bearer opaque-2" }, sid)).toContain("ask");
    expect(seen).toContain("Bearer opaque-2");
    // A principal whose agent is not in the database gets nothing.
    app.agents.remove("codex");
    expect((await send(http.ports[0]!, { headers: { Authorization: "Bearer opaque-1" }, body: INIT })).status).toBe(401);
    current = false;
  });
});

describe("the origin policy of the MCP listener", () => {
  it("refuses a foreign Host and a foreign Origin, and accepts its own", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const http = await start(app);
    const port = http.ports[0]!;
    const ok = await send(port, { headers: { ...bearer(token), Origin: `http://127.0.0.1:${port}` }, body: INIT });
    expect(ok.status).toBe(200);
    expect((await send(port, { headers: { ...bearer(token), Origin: `http://localhost:${port}` }, body: INIT })).status).toBe(200);
    for (const [headers, message] of [
      [{ Host: "evil.example" }, "host not allowed"],
      [{ Host: `evil.example:${port}` }, "host not allowed"],
      [{ Host: `127.0.0.1:${port + 1}` }, "host not allowed"],
      [{ Origin: "http://evil.example" }, "origin not allowed"],
      [{ Origin: `https://127.0.0.1:${port}` }, "origin not allowed"],
      [{ Origin: "null" }, "origin not allowed"],
    ] as Array<[Record<string, string>, string]>) {
      const reply = await send(port, { headers: { ...bearer(token), ...headers }, body: INIT });
      expect([reply.status, JSON.parse(reply.text).error.message]).toEqual([403, message]);
    }
    // The host check comes before the token check: a wrong Host learns nothing about a token.
    expect((await send(port, { headers: { Host: "evil.example" }, body: INIT })).status).toBe(403);
  });

  it("the two local policies give the answers of the old inline checks", () => {
    const mcp = new McpOriginPolicy(new Set(["127.0.0.1:7410", "localhost:7410"]));
    expect(mcp.checkHost({ host: "127.0.0.1:7410", origin: undefined })).toEqual({ ok: true });
    expect(mcp.checkHost({ host: "LOCALHOST:7410", origin: undefined })).toEqual({ ok: false, status: 403, message: "host not allowed" });
    expect(mcp.checkHost({ host: undefined, origin: undefined })).toEqual({ ok: false, status: 403, message: "host not allowed" });
    expect(mcp.checkOrigin({ host: "127.0.0.1:7410", origin: undefined })).toEqual({ ok: true });
    expect(mcp.checkOrigin({ host: "127.0.0.1:7410", origin: "http://localhost:7410" })).toEqual({ ok: true });
    expect(mcp.checkOrigin({ host: "127.0.0.1:7410", origin: "http://localhost:7411" })).toEqual({ ok: false, status: 403, message: "origin not allowed" });
    const web = new WebOriginPolicy(new Set(["127.0.0.1:7420", "box.example.ts.net"]));
    expect(web.checkHost({ host: "Box.Example.ts.net", origin: undefined })).toEqual({ ok: true });
    expect(web.checkHost({ host: "evil.example", origin: undefined })).toEqual({ ok: false, status: 421, message: "Host not allowed." });
    expect(web.checkOrigin({ host: "127.0.0.1:7420", origin: "http://127.0.0.1:7420", secure: false })).toEqual({ ok: true });
    expect(web.checkOrigin({ host: "127.0.0.1:7420", origin: undefined, fetchSite: "none" })).toEqual({ ok: true });
    expect(web.checkOrigin({ host: "127.0.0.1:7420", origin: "https://127.0.0.1:7420", secure: false })).toEqual({ ok: false, status: 403, message: "Cross-origin request refused." });
    expect(web.checkOrigin({ host: "127.0.0.1:7420", origin: "http://evil.example", secure: false })).toEqual({ ok: false, status: 403, message: "Cross-origin request refused." });
    expect(web.checkOrigin({ host: "evil.example", origin: "http://evil.example", secure: false })).toEqual({ ok: false, status: 403, message: "Cross-origin request refused." });
    expect(web.checkOrigin({ host: "127.0.0.1:7420", origin: "null", secure: false })).toEqual({ ok: false, status: 403, message: "Cross-origin request refused." });
    expect(web.checkOrigin({ host: "127.0.0.1:7420", origin: undefined, fetchSite: "cross-site" })).toEqual({ ok: false, status: 403, message: "Cross-site request refused." });
    expect(web.checkOrigin({ host: "127.0.0.1:7420", origin: undefined, fetchSite: "same-site" })).toEqual({ ok: false, status: 403, message: "Cross-site request refused." });
    expect(web.checkOrigin({ host: "box.example.ts.net", origin: "https://box.example.ts.net", secure: true })).toEqual({ ok: true });
  });

  it("a caller can pass a stricter policy", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const http = await start(app, { originPolicy: () => ({ checkHost: () => ({ ok: true }), checkOrigin: () => ({ ok: false, status: 403, message: "closed" }) }) });
    const reply = await send(http.ports[0]!, { headers: bearer(token), body: INIT });
    expect([reply.status, JSON.parse(reply.text).error.message]).toEqual([403, "closed"]);
  });
});

describe("session limits", () => {
  const registry = (limits: { maxSessions: number; maxPerAgent: number; idleMs: number }) => {
    const closed: Array<[string, CloseReason]> = [];
    let now = 1000;
    const sessions = new SessionRegistry<{ agentId: string; lastSeen: number }>(limits, (id, _s, reason) => closed.push([id, reason]), () => now);
    const add = (id: string, agentId: string) => { now += 1; sessions.add(id, { agentId, lastSeen: now }); };
    return { sessions, closed, add, tick: (ms: number) => { now += ms; } };
  };

  it("a new session over the agent limit closes that agent's oldest session, and no other agent's", () => {
    const r = registry({ maxSessions: 10, maxPerAgent: 2, idleMs: 1000 });
    r.add("a1", "a"); r.add("b1", "b"); r.add("a2", "a");
    r.tick(5);
    r.sessions.touch(r.sessions.get("a1")!);
    r.add("a3", "a");
    expect(r.closed).toEqual([["a2", "agent_limit"]]);
    expect(r.sessions.countFor("a")).toBe(2);
    expect(r.sessions.get("b1")).toBeDefined();
  });

  it("a new session over the total limit closes the oldest session of all, and the count never passes the limit", () => {
    const r = registry({ maxSessions: 3, maxPerAgent: 3, idleMs: 1000 });
    for (const [id, agent] of [["a1", "a"], ["b1", "b"], ["c1", "c"], ["d1", "d"], ["d2", "d"]] as const) {
      r.add(id, agent);
      expect(r.sessions.size).toBeLessThanOrEqual(3);
    }
    expect(r.closed).toEqual([["a1", "total_limit"], ["b1", "total_limit"]]);
  });

  it("at the total limit, a busy agent closes its own sessions and never the session of another agent", () => {
    const r = registry({ maxSessions: 5, maxPerAgent: 5, idleMs: 1000 });
    // b1 is the session that was idle the longest. It can wait inside a long tool call.
    r.add("b1", "b");
    for (let n = 1; n <= 30; n++) r.add(`a${n}`, "a");
    expect(r.sessions.size).toBe(5);
    expect(r.sessions.get("b1")).toBeDefined();
    expect(r.closed.every(([id, reason]) => id.startsWith("a") && reason === "total_limit")).toBe(true);
    expect(r.closed).toHaveLength(26);
    // A new agent still gets a session: the agent with the most sessions gives one up.
    r.add("c1", "c");
    expect(r.sessions.get("c1")).toBeDefined();
    expect(r.sessions.get("b1")).toBeDefined();
    expect(r.sessions.countFor("a")).toBe(3);
  });

  it("the config refuses a limit for one agent that is above the total limit", () => {
    expect(() => testConfig("mcp: { max_sessions: 100 }")).toThrow("max_sessions_per_agent cannot be above");
    expect(testConfig("mcp: { max_sessions: 100, max_sessions_per_agent: 100 }").mcp.max_sessions).toBe(100);
  });

  it("the sweep closes only a session that was idle for longer than the limit", () => {
    const r = registry({ maxSessions: 10, maxPerAgent: 10, idleMs: 1000 });
    r.add("old", "a");
    r.tick(600);
    r.add("new", "a");
    r.tick(600);
    expect(r.sessions.sweep()).toBe(1);
    expect(r.closed).toEqual([["old", "idle"]]);
    expect(r.sessions.get("new")).toBeDefined();
    expect(r.sessions.drain()).toHaveLength(1);
    expect(r.sessions.size).toBe(0);
  });

  it("refuses a limit that is not a positive integer", () => {
    expect(() => registry({ maxSessions: 0, maxPerAgent: 1, idleMs: 1 })).toThrow("positive integer");
    expect(() => parseConfig(`bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\nmcp: { max_sessions: 0 }`)).toThrow();
  });

  it("the defaults are one hour, 256 sessions for each agent and 1024 in total", () => {
    expect(testConfig().mcp).toEqual({ max_sessions: 1024, max_sessions_per_agent: 256, session_idle_minutes: 60, socket_hosts: ["localhost"] });
  });

  it("no new session is refused at the limit: the oldest one ends with 404 and the client starts again", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const other = app.agents.add("other").token;
    const http = await start(app, { sessions: { maxPerAgent: 2 } });
    const port = http.ports[0]!;
    const mine = await session(port, bearer(other));
    const first = await session(port, bearer(token));
    const second = await session(port, bearer(token));
    const third = await session(port, bearer(token));
    const gone = await send(port, { headers: { ...bearer(token), "Mcp-Session-Id": first }, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
    expect([gone.status, JSON.parse(gone.text).error.message]).toEqual([404, "unknown session"]);
    for (const [sid, auth] of [[second, token], [third, token], [mine, other]] as const) expect(await listTools(port, bearer(auth), sid)).toContain("ask");
  });

  it("an idle session ends, and a used session stays", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    let now = 0;
    const http = await start(app, { sessions: { idleMs: 1000, sweepMs: 20, now: () => now } });
    const port = http.ports[0]!;
    const idle = await session(port, bearer(token));
    const used = await session(port, bearer(token));
    now = 900;
    expect(await listTools(port, bearer(token), used)).toContain("ask");
    now = 1500;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((await send(port, { headers: { ...bearer(token), "Mcp-Session-Id": idle }, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } })).status).toBe(404);
    expect(await listTools(port, bearer(token), used)).toContain("ask");
  });
});

describe("tool schemas", () => {
  it("are built one time at startup, not for each session", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex", { chatApproval: true });
    const http = await start(app);
    const atStart = toolSchemaStats();
    expect(atStart.built).toBeGreaterThan(30);
    expect(atStart.converted).toBeGreaterThan(30);
    for (let n = 0; n < 3; n++) {
      const sid = await session(http.ports[0]!, bearer(token));
      expect((await listTools(http.ports[0]!, bearer(token), sid)).length).toBeGreaterThan(5);
    }
    expect(toolSchemaStats()).toEqual(atStart);
  });
});

describe("the Unix socket mode", () => {
  const socketPath = () => join(process.env.WARDEN_HOME!, `mcp-${Math.random().toString(36).slice(2, 8)}.sock`);

  it("refuses a socket in a folder that other users can write", async () => {
    // A short name: a socket path has a limit of 100 bytes.
    const folder = join(process.env.WARDEN_HOME!, `o-${Math.random().toString(36).slice(2, 5)}`);
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o777);
    await expect(start(makeApp(), { socketPath: join(folder, "m.sock") })).rejects.toThrow("open to other users");
    chmodSync(folder, 0o770);
    await expect(start(makeApp(), { socketPath: join(folder, "m.sock") })).rejects.toThrow("open to other users");
    expect(existsSync(join(folder, "m.sock"))).toBe(false);
  });

  it("is off by default: the listener uses 127.0.0.1", async () => {
    const http = await start(makeApp());
    expect(http.urls).toHaveLength(1);
    expect(http.urls[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  });

  it("listens on a private socket file and on no TCP port, with the same sign-in and host checks", async () => {
    const path = socketPath();
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const http = await start(app, { socketPath: path });
    expect(http.ports).toEqual([]);
    expect(http.urls).toEqual([`unix:${path}`]);
    const stat = lstatSync(path);
    expect(stat.isSocket()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    expect((await send(path, { headers: { Host: "localhost" }, body: INIT })).status).toBe(401);
    expect((await send(path, { headers: { Host: "evil.example", ...bearer(token) }, body: INIT })).status).toBe(403);
    const sid = await session(path, { Host: "localhost", ...bearer(token) });
    expect(await listTools(path, { Host: "localhost", ...bearer(token) }, sid)).toContain("ask");
    await http.close();
    expect(existsSync(path)).toBe(false);
  });

  it("reads the path and the host names from the config", async () => {
    const path = socketPath();
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const http = await startHttp(app, testConfig(`mcp: { socket_path: "${path}", socket_hosts: ["warden.internal"] }`));
    open.push(http);
    expect(http.ports).toEqual([]);
    expect((await send(path, { headers: { Host: "localhost", ...bearer(token) }, body: INIT })).status).toBe(403);
    expect((await send(path, { headers: { Host: "warden.internal", ...bearer(token) }, body: INIT })).status).toBe(200);
  });

  it("replaces a stale socket file, and refuses a busy socket and a file that is not a socket", async () => {
    const stale = socketPath();
    mkdirSync(process.env.WARDEN_HOME!, { recursive: true });
    // A process that dies with no cleanup leaves its socket file behind.
    spawnSync(process.execPath, ["-e", "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", stale]);
    expect(lstatSync(stale).isSocket()).toBe(true);
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const replaced = await start(app, { socketPath: stale });
    expect((await send(stale, { headers: { Host: "localhost", ...bearer(token) }, body: INIT })).status).toBe(200);
    // The socket is now in use: a second listener must not take it.
    await expect(start(makeApp(), { socketPath: stale })).rejects.toThrow("Another process listens");
    expect((await send(stale, { headers: { Host: "localhost", ...bearer(token) }, body: INIT })).status).toBe(200);
    await replaced.close();
    const file = socketPath();
    writeFileSync(file, "not a socket");
    await expect(start(makeApp(), { socketPath: file })).rejects.toThrow("it is not a socket");
    expect(existsSync(file)).toBe(true);
    rmSync(file);
    await expect(start(makeApp(), { socketPath: "relative.sock" })).rejects.toThrow("absolute");
    await expect(start(makeApp(), { socketPath: `/tmp/${"x".repeat(120)}.sock` })).rejects.toThrow("too long");
  });
});

describe("bind addresses", () => {
  it("never a wildcard, an IPv6 or a LAN address", () => {
    for (const bad of [["0.0.0.0"], ["127.0.0.1", "0.0.0.0"], ["::"], ["127.0.0.1", "::1"], ["127.0.0.1", "192.168.1.10"], ["127.0.0.1", "10.0.0.5"], ["100.109.13.15"],
      ["127.0.0.1", "100.64.0.1", "100.64.0.2"], ["127.0.0.1", "127.0.0.1"], []]) {
      expect(() => validateBind(bad)).toThrow("Bind only 127.0.0.1 and one Tailscale IPv4 address.");
    }
    expect(() => validateBind(["127.0.0.1"])).not.toThrow();
    expect(() => validateBind(["127.0.0.1", "100.109.13.15"])).not.toThrow();
    for (const bind of ['["0.0.0.0"]', '["127.0.0.1", "192.168.1.10"]', '["::"]']) {
      expect(() => parseConfig(`bind: ${bind}\nsubject: { name: "Alex" }`)).toThrow();
    }
  });
});

describe("the hosted flag", () => {
  it("is off unless WARDEN_HOSTED is 1 or true", () => {
    for (const off of [undefined, "", "0", "false", " FALSE "]) expect(profileFromFlag(off)).toBe(SELF_HOSTED);
    for (const on of ["1", "true", "TRUE"]) expect(profileFromFlag(on)).toBe(HOSTED);
    expect(() => profileFromFlag("yes")).toThrow("WARDEN_HOSTED");
    expect(makeApp().profile).toBe(SELF_HOSTED);
    expect(capabilitiesOf(SELF_HOSTED)).toEqual({ chatApproval: true, formExperiments: true, whatsapp: true, feedback: true, localCommands: true });
    expect(Object.values(capabilitiesOf(HOSTED)).every((value) => value === false)).toBe(true);
  });

  it("the hosted adapters are not in this build: each one refuses, and the hosted listener does not start", async () => {
    await expect(hostedAuthenticator.authenticate({ authorization: "Bearer x" })).rejects.toThrow("is not available in self-hosted Warden.");
    expect(() => hostedAuthenticator.assertCurrent({ tenant: "t", agentId: "a", method: "oauth", scopes: [], binding: "b" })).toThrow(HostedOnlyError);
    await expect(hostedOwnerAuth.authenticate({ headers: {}, secure: true })).rejects.toThrow(HostedOnlyError);
    const app = makeApp({}, undefined, { ports: { profile: HOSTED }, googleFetch: noGoogleFetch });
    app.agents.add("codex");
    await expect(startHttp(app, testConfig(), { port: 0 })).rejects.toThrow("Hosted agent sign-in (signed assertion and MCP OAuth) is not available in self-hosted Warden.");
  });

  it("with a sign-in adapter from outside, the hosted profile hides the weak approval tool, the form tests and feedback", async () => {
    const tools = async (profile: typeof HOSTED) => {
      const app = makeApp({}, undefined, { ports: { profile }, ...(profile.hosted ? { googleFetch: noGoogleFetch } : {}) });
      const { token } = app.agents.add("codex", { chatApproval: true });
      const http = await start(app, { authenticator: new LocalBearerAuthenticator(app.agents) }, `form_probe_until: "2099-01-01T00:00:00Z"`);
      return listTools(http.ports[0]!, bearer(token), await session(http.ports[0]!, bearer(token)));
    };
    const local = await tools(SELF_HOSTED);
    const hosted = await tools(HOSTED);
    const removed = ["test_approval_form", "list_form_experiments", "test_form_experiment", "test_form_unannotated", "approve_request", "submit_feedback",
      // Without a Google account, self-hosted Warden lists every Google tool. The hosted profile lists the Calendar reads only.
      ...GOOGLE_TOOLS.filter((name) => !["gcal_list_calendars", "gcal_list_events", "gcal_get_event"].includes(name))];
    for (const name of removed) expect(local).toContain(name);
    expect(hosted).toEqual(local.filter((name) => !removed.includes(name)));
  });
});
