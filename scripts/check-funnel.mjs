#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { join } from "node:path";

try {
  const { values } = parseArgs({ options: { agent: { type: "string" } } });
  const home = process.env.WARDEN_HOME ?? join(homedir(), ".config", "warden");
  const { publicOrigin, legacyToken } = JSON.parse(readFileSync(join(home, "funnel.json"), "utf8"));
  const url = new URL(publicOrigin);
  if (url.protocol !== "https:") throw new Error("The public URL must use HTTPS.");
  // refuse the retired shared token before any network call.
  if (!values.agent && legacyToken === false) throw new Error("The shared Funnel token is retired. Use --agent <id>.");
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  const addresses = await resolver.resolve4(url.hostname);
  const publicAddresses = addresses.filter(ip => {
    const [a,b] = ip.split(".").map(Number);
    return ![0,10,127].includes(a) && a < 224 && !(a===100 && b>=64 && b<=127) &&
      !(a===172 && b>=16 && b<=31) && !(a===192 && b===168) && !(a===169 && b===254) && !(a===198 && [18,19].includes(b));
  });
  if (!publicAddresses.length) throw new Error("No public Funnel IPv4 address is available yet.");
  // Loaded only for --agent, so the retired check above runs without a build.
  const token = values.agent ? (await import("../dist/token-files.js")).savedToken(values.agent).token : readFileSync(join(home, "funnel-token"), "utf8").trim();
  if (!/^(?:[a-f0-9]{64}|wdn_[A-Za-z0-9_-]{43})$/.test(token)) throw new Error("Invalid public token file.");
  function curl(address, args, credential) {
    const base = ["--silent", "--show-error", "--max-time", "20", "--noproxy", "*", "--resolve", `${url.hostname}:${url.port || "443"}:${address}`];
    // The credential goes through stdin, never through argv or a printed command.
    const input = credential ? `header = ${JSON.stringify(`Authorization: Bearer ${credential}`)}\n` : "";
    return execFileSync("curl", [...base, "--config", "-", ...args, publicOrigin + "/mcp"], { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  }
  let address;
  let denied;
  const failedRelays = [];
  for (const candidate of publicAddresses) {
    try { denied = curl(candidate, ["--output", "/dev/null", "--write-out", "%{http_code}"]); address = candidate; break; }
    catch { failedRelays.push(candidate); }
  }
  if (!address) throw new Error("The public curl check failed for every Funnel relay. Check Funnel status and public DNS.");
  if (denied !== "401") throw new Error(`No-token request returned ${denied}, expected 401.`);
  const wrongToken = curl(address, ["--output", "/dev/null", "--write-out", "%{http_code}"], "0".repeat(64));
  if (wrongToken !== "401") throw new Error(`Invalid-token request returned ${wrongToken}, expected 401.`);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "public-path-check", version: "1" } } });
  const reply = curl(address, ["--include", "--header", "Accept: application/json, text/event-stream", "--header", "Content-Type: application/json", "--data-binary", body], token);
  if (!/^HTTP\/\S+ 200/m.test(reply) || !reply.includes('"name":"warden"')) throw new Error("Authenticated MCP initialization failed.");
  const session = reply.match(/^mcp-session-id:\s*([^\r\n]+)/im)?.[1];
  if (session) curl(address, ["--request", "DELETE", "--header", `Mcp-Session-Id: ${session}`], token);
  console.log(JSON.stringify({ url: publicOrigin + "/mcp", transport: "Streamable HTTP", credential: values.agent ?? "shared (legacy)", route: "Public DNS and public Funnel relay; Tailscale DNS bypassed", relay: address, failedRelays, noToken: 401, wrongToken: 401, initialize: 200 }));
} catch (error) {
  // curl errors can contain request details; never print its captured command or output.
  console.error(error.status !== undefined ? "The public curl check failed. Check Funnel status and public DNS." : error.message);
  process.exitCode = 1;
}
