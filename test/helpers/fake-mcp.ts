import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A stateless MCP server on 127.0.0.1, like Google's. Each request gets a new McpServer. */
export async function startFakeMcp(register: (server: McpServer, calls: string[], token: string) => void, opts: { token?: string | ((t: string) => boolean) } = {}) {
  const tokens: string[] = [];
  const calls: string[] = [];
  const accept = typeof opts.token === "function" ? opts.token : (t: string) => opts.token === undefined || t === opts.token;
  const http = createServer(async (req, res) => {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    tokens.push(token);
    if (!accept(token)) { res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end(); return; }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const server = new McpServer({ name: "fake", version: "1" });
    register(server, calls, token);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  return { url, tokens, calls, close: () => new Promise<void>((r) => { http.closeAllConnections(); http.close(() => r()); }) };
}
