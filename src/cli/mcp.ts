/** warden mcp stdio: a local stdio MCP server for a client that cannot use the MCP address of a self-hosted Warden itself. */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseArgs } from "node:util";
import { relayUrl, runStdioRelay } from "../mcp/stdio-relay.js";
import { UNKNOWN, type Command } from "./shared.js";

/** The only place of the token. An argument would show it in the process list. */
export const TOKEN_ENV = "WARDEN_MCP_TOKEN";

export const mcp: Command = async (sub, rest, { io }) => {
  if (sub !== "stdio") return UNKNOWN;
  let url: string | undefined;
  // The parser repeats a wrong argument in its error, and that can be a pasted token.
  try { url = parseArgs({ args: rest, options: { url: { type: "string" } } }).values.url; }
  catch { throw new Error("Usage: warden mcp stdio --url <address>"); }
  const target = relayUrl(url);
  const token = process.env[TOKEN_ENV]?.trim();
  if (!token) throw new Error(`Set ${TOKEN_ENV} to the token of the agent.`);
  // No child process gets the token.
  delete process.env[TOKEN_ENV];
  const stop = new AbortController();
  const end = () => stop.abort();
  // The transport of the SDK does not report the end of stdin.
  process.stdin.once("end", end).once("close", end);
  process.once("SIGINT", end).once("SIGTERM", end);
  // stdout holds the protocol only.
  await runStdioRelay({ local: new StdioServerTransport(), url: target, token, log: (line) => io.err(`[warden] ${line}`) }, stop.signal);
  return 0;
};
