import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildMcpServer } from "../../src/mcp/server.js";
import { makeApp, testConfig } from "../helpers.js";

/**
 * The golden tools/list answer: every tool that Warden can offer, with its description and both schemas.
 * The snapshot was written from the code before Phase 5 (transports). A tool name or an input shape must not change.
 * To write the file again on purpose: WARDEN_GOLDEN_WRITE=1.
 */
const path = fileURLToPath(new URL("./snapshots/tools-list.json", import.meta.url));

async function listAll(): Promise<unknown[]> {
  const app = makeApp({});
  // Every source is on, so the list holds every tool.
  app.toolSet.available = () => true;
  const agent = app.agents.add("golden", { chatApproval: true }).agent;
  const config = testConfig(`form_probe_until: "2099-01-01T00:00:00Z"`);
  const server = buildMcpServer(app, config, agent);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "golden", version: "1" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try { return (await client.listTools()).tools; }
  finally { await client.close(); await server.close(); app.close(); }
}

it("tools/list is byte-identical to the snapshot", async () => {
  const tools = await listAll();
  const text = JSON.stringify(tools, null, 2) + "\n";
  if (process.env.WARDEN_GOLDEN_WRITE === "1" || !existsSync(path)) writeFileSync(path, text);
  expect(text).toBe(readFileSync(path, "utf8"));
  expect(tools.length).toBeGreaterThan(30);
});

it("a second session gets the same list", async () => {
  expect(JSON.stringify(await listAll(), null, 2) + "\n").toBe(readFileSync(path, "utf8"));
});
