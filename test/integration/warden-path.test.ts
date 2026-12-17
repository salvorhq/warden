// "/warden" is an exact alias of "/mcp" in the funnel proxy and in the Warden server.
import { randomBytes } from "node:crypto";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { startFunnelProxy } from "../../src/funnel-proxy.js";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";

const PUBLIC = "https://warden.example:10000";
const TUNNEL = "https://mcp.example.com";
const UPSTREAM_TOKEN = `wdn_${"u".repeat(43)}`;
const AGENT_TOKEN = `wdn_${"a".repeat(43)}`;
const SHARED = randomBytes(32).toString("hex");

interface Reply { status: number | undefined; body: string; auth: string | undefined }
interface Seen { url: string | undefined; headers: IncomingHttpHeaders }

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** A fake upstream that records each request and answers 200. */
async function fakeUpstream() {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { port: (server.address() as AddressInfo).port, seen };
}

async function proxyFor(upstreamPort: number, extra: { publicOrigins?: string[]; legacyToken?: boolean } = {}) {
  const proxy = await startFunnelProxy({ port: 0, upstreamPort, publicOrigin: PUBLIC, token: SHARED, upstreamToken: UPSTREAM_TOKEN, ...extra });
  cleanup.push(() => proxy.close());
  return proxy;
}

function call(port: number, path: string, headers: Record<string, string> = {}, method = "POST"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body, auth: res.headers["www-authenticate"] }));
    });
    req.on("error", reject);
    req.end("{}");
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("funnel proxy: /warden and /mcp", () => {
  it("gives identical results on both paths and sends both upstream as /mcp", async () => {
    const results: Record<string, unknown[]> = {};
    for (const path of ["/mcp", "/warden"]) {
      const upstream = await fakeUpstream();
      const proxy = await proxyFor(upstream.port);
      const go = (headers: Record<string, string>, suffix = "") => call(proxy.port, path + suffix, headers);
      const out: unknown[] = [];
      out.push(await go({}));                                                         // no token
      out.push(await go(bearer("wrong")));                                            // bad token
      out.push(await go({ ...bearer(`wdn_${"x".repeat(42)}`) }));                     // malformed per-agent token
      out.push(await go({ host: "evil.example" }));                                   // no token and wrong Host: 401 first
      out.push(await go({ ...bearer(AGENT_TOKEN), host: "evil.example" }));           // wrong Host
      out.push(await go({ ...bearer(AGENT_TOKEN), origin: "https://evil.example" }));  // wrong Origin
      out.push(await go({ ...bearer(SHARED), origin: "https://evil.example" }));
      expect(upstream.seen).toHaveLength(0);
      out.push(await go({ ...bearer(AGENT_TOKEN), origin: PUBLIC, "mcp-session-id": "s1", cookie: "x=1" }, "?a=1&b=2"));
      out.push(await go(bearer(SHARED)));
      out.push(upstream.seen.map((s) => ({
        url: s.url, authorization: s.headers.authorization, session: s.headers["mcp-session-id"], cookie: s.headers.cookie, origin: s.headers.origin,
      })));
      results[path] = out;
    }
    expect(results["/warden"]).toEqual(results["/mcp"]);
    const [none, bad, malformed, noTokenWrongHost, host, origin, sharedOrigin, ok, shared, seen] = results["/warden"]! as Reply[];
    for (const r of [none, bad, malformed, noTokenWrongHost]) expect(r).toEqual({ status: 401, body: '{"error":"unauthorized"}', auth: "Bearer" });
    for (const r of [host, origin, sharedOrigin]) expect(r).toEqual({ status: 403, body: '{"error":"request rejected"}', auth: undefined });
    for (const r of [ok, shared]) expect(r).toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(seen).toEqual([
      { url: "/mcp?a=1&b=2", authorization: `Bearer ${AGENT_TOKEN}`, session: "s1", cookie: undefined, origin: undefined },
      { url: "/mcp", authorization: `Bearer ${UPSTREAM_TOKEN}`, session: undefined, cookie: undefined, origin: undefined },
    ]);
  });

  it("rejects the shared token on both paths when legacy is off", async () => {
    const upstream = await fakeUpstream();
    const proxy = await proxyFor(upstream.port, { legacyToken: false });
    for (const path of ["/mcp", "/warden"]) {
      expect(await call(proxy.port, path, bearer(SHARED))).toEqual({ status: 401, body: '{"error":"unauthorized"}', auth: "Bearer" });
      expect((await call(proxy.port, path, bearer(AGENT_TOKEN))).status).toBe(200);
    }
    expect(upstream.seen.map((s) => [s.url, s.headers.authorization])).toEqual([["/mcp", `Bearer ${AGENT_TOKEN}`], ["/mcp", `Bearer ${AGENT_TOKEN}`]]);
  });

  it("returns 404 for every other path", async () => {
    const upstream = await fakeUpstream();
    const proxy = await proxyFor(upstream.port);
    for (const path of ["/warden/", "/warden/x", "/wardenx", "/vault", "/mcp/", "/mcp/x", "/", "/WARDEN", "/memory"]) {
      expect(await call(proxy.port, path, bearer(AGENT_TOKEN)), path).toEqual({ status: 404, body: '{"error":"request rejected"}', auth: undefined });
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it("accepts the hosts and origins of publicOrigins and rejects unknown ones", async () => {
    const upstream = await fakeUpstream();
    const proxy = await proxyFor(upstream.port, { publicOrigins: [TUNNEL] });
    for (const path of ["/mcp", "/warden"]) {
      expect((await call(proxy.port, path, { ...bearer(AGENT_TOKEN), host: "mcp.example.com", origin: TUNNEL })).status).toBe(200);
      expect((await call(proxy.port, path, { ...bearer(AGENT_TOKEN), host: "warden.example:10000", origin: PUBLIC })).status).toBe(200);
      // The Host and the Origin are separate allowlists, as for publicOrigin alone.
      expect((await call(proxy.port, path, { ...bearer(AGENT_TOKEN), host: "mcp.example.com", origin: PUBLIC })).status).toBe(200);
      expect((await call(proxy.port, path, { ...bearer(AGENT_TOKEN), host: "other.example.com" })).status).toBe(403);
      expect((await call(proxy.port, path, { ...bearer(AGENT_TOKEN), host: "mcp.example.com:443" })).status).toBe(403);
      expect((await call(proxy.port, path, { ...bearer(AGENT_TOKEN), host: "mcp.example.com", origin: "https://other.example.com" })).status).toBe(403);
      expect((await call(proxy.port, path, { ...bearer(AGENT_TOKEN), host: "mcp.example.com", origin: "http://mcp.example.com" })).status).toBe(403);
    }
    expect(upstream.seen.every((s) => s.url === "/mcp")).toBe(true);
    expect(upstream.seen).toHaveLength(6);
  });

  it("without publicOrigins accepts only publicOrigin and the loopback hosts, as before", async () => {
    const upstream = await fakeUpstream();
    const proxy = await proxyFor(upstream.port);
    expect((await call(proxy.port, "/mcp", { ...bearer(AGENT_TOKEN), host: "warden.example:10000", origin: PUBLIC })).status).toBe(200);
    expect((await call(proxy.port, "/mcp", { ...bearer(AGENT_TOKEN), host: `localhost:${proxy.port}` })).status).toBe(200);
    expect((await call(proxy.port, "/mcp", { ...bearer(AGENT_TOKEN), host: "mcp.example.com" })).status).toBe(403);
    expect((await call(proxy.port, "/mcp", { ...bearer(AGENT_TOKEN), origin: TUNNEL })).status).toBe(403);
  });

  it("refuses to start with an invalid publicOrigins entry", async () => {
    const bad: unknown[] = [
      ["http://mcp.example.com"], ["https://mcp.example.com/warden"], ["https://mcp.example.com/"], ["mcp.example.com"],
      ["https://user:pw@mcp.example.com"], ["https://MCP.example.com"], [""], [42], [TUNNEL, "nope"], "https://mcp.example.com",
    ];
    for (const publicOrigins of bad) {
      await expect(startFunnelProxy({ port: 0, upstreamPort: 1, publicOrigin: PUBLIC, token: SHARED, upstreamToken: UPSTREAM_TOKEN,
        publicOrigins: publicOrigins as string[] }), JSON.stringify(publicOrigins)).rejects.toThrow(/publicOrigins must be/);
    }
    await expect(startFunnelProxy({ port: 0, upstreamPort: 1, publicOrigin: "https://warden.example/mcp", token: SHARED, upstreamToken: UPSTREAM_TOKEN }))
      .rejects.toThrow("publicOrigin must be an HTTPS origin without a path.");
  });
});

describe("Warden server and proxy: /warden and /mcp", () => {
  async function setup() {
    const app = makeApp();
    const http = await startHttp(app, testConfig(), { port: 0 });
    const backend = app.agents.add("funnel");
    const proxy = await startFunnelProxy({ port: 0, upstreamPort: http.ports[0]!, publicOrigin: PUBLIC, publicOrigins: [TUNNEL], token: SHARED, upstreamToken: backend.token });
    cleanup.push(() => app.close(), () => http.close(), () => proxy.close());
    return { app, http, proxy, agent: app.agents.add("claude-code") };
  }

  async function tools(url: string, token: string, headers: Record<string, string> = {}) {
    const client = new Client({ name: "warden-path-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}`, ...headers } } });
    await client.connect(transport);
    cleanup.push(() => client.close());
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    await transport.terminateSession();
    return { name: client.getServerVersion()?.name, names };
  }

  it("gives the same status on both paths before a session", async () => {
    const { http, agent } = await setup();
    const port = http.ports[0]!;
    const results: Record<string, unknown[]> = {};
    for (const path of ["/mcp", "/warden"]) {
      results[path] = [
        await call(port, path),
        await call(port, path, bearer("wrong")),
        await call(port, path, { ...bearer(agent.token), host: "evil.example" }),
        await call(port, path, { ...bearer(agent.token), origin: "https://evil.example" }),
        await call(port, path, { ...bearer(agent.token), "mcp-session-id": "absent" }),
        await call(port, path, bearer(agent.token), "GET"),
      ];
    }
    expect(results["/warden"]).toEqual(results["/mcp"]);
    expect((results["/warden"] as Reply[]).map((r) => r.status)).toEqual([401, 401, 403, 403, 404, 400]);
    for (const path of ["/warden/", "/warden/x", "/wardenx", "/vault"]) expect((await call(port, path, bearer(agent.token))).status, path).toBe(404);
  });

  it("lets an agent initialize and list the same tools on both paths, direct and through the proxy", async () => {
    const { http, proxy, agent } = await setup();
    const direct = http.urls[0]!.replace(/\/mcp$/, "");
    expect(http.urls[0]).toMatch(/\/mcp$/);
    const viaMcp = await tools(`${direct}/mcp`, agent.token);
    expect(viaMcp.name).toBe("warden");
    expect(viaMcp.names).toContain("ask");
    expect(viaMcp.names).not.toContain("memory_recall");
    expect(await tools(`${direct}/warden`, agent.token)).toEqual(viaMcp);
    const public_ = `http://127.0.0.1:${proxy.port}`;
    expect(await tools(`${public_}/warden`, agent.token, { Origin: TUNNEL })).toEqual(viaMcp);
    expect(await tools(`${public_}/mcp`, agent.token, { Origin: PUBLIC })).toEqual(viaMcp);
    expect(await tools(`${public_}/warden`, SHARED)).toEqual(await tools(`${public_}/mcp`, SHARED));
  });
});
