/** warden web serve: the owner web app in the foreground. The launchd web service runs this. */
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "../config.js";
import { ensureWebToken } from "../web/auth.js";
import { startWeb, validateWebHosts, WEB_PORT } from "../web/server.js";
import { tailscaleDnsName, tailscaleIp, UNKNOWN, type Command } from "./shared.js";
import { paths } from "../setup/paths.js";

/** The TCP address of the MCP listener. undefined with mcp.socket_path: Warden then listens only on the Unix socket. */
export const localMcpUrl = (config: Pick<Config, "port" | "mcp">): string | undefined =>
  config.mcp.socket_path ? undefined : `http://127.0.0.1:${config.port}/mcp`;

export const web: Command = async (sub, rest, { io, openManaged }) => {
  if (sub !== "serve") return UNKNOWN;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true,
    options: { host: { type: "string", multiple: true }, name: { type: "string", multiple: true }, "public-origin": { type: "string", multiple: true }, port: { type: "string" } } });
  if (positionals.length) return UNKNOWN;
  // config.yaml (web:) gives the defaults, so the launchd service and a manual start match.
  const config = loadConfig();
  const webConfig = config.web;
  const port = Number(values.port ?? webConfig.port ?? WEB_PORT);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("The port must be an integer from 1 to 65535.");
  const requested = values.host?.flatMap((h) => h.split(",")).map((h) => h.trim()) ?? webConfig.hosts;
  let hosts: string[];
  if (requested) hosts = requested;
  else {
    const ip = tailscaleIp();
    if (!ip) io.err("Tailscale is down. The web app binds 127.0.0.1 only.");
    hosts = ip ? ["127.0.0.1", ip] : ["127.0.0.1"];
  }
  validateWebHosts(hosts);
  const { created } = ensureWebToken();
  if (created) io.err(`A new web access token is saved in ${paths.webToken()}.`);
  const { app } = openManaged();
  // The Tailscale MagicDNS name is accepted in the Host header when Warden binds a non-loopback address.
  const names = values.name?.flatMap((h) => h.split(",")).map((h) => h.trim()).filter(Boolean) ?? webConfig.names
    ?? (hosts.some((h) => h !== "127.0.0.1") ? [tailscaleDnsName()].filter((n): n is string => Boolean(n)) : []);
  const origins = values["public-origin"] ?? webConfig.public_origins;
  const mcpUrl = localMcpUrl(config);
  const web = await startWeb(app, { hosts, hostNames: names, publicOrigins: origins, port, ...(mcpUrl ? { mcpUrl } : {}), ...(webConfig.approval_origin ? { deviceOrigin: webConfig.approval_origin } : {}) });
  for (const o of origins) io.out(`The Warden web app is served at ${o}/ through the local HTTPS proxy`);
  for (const u of web.urls) io.out(`The Warden web app listens on ${u}`);
  io.out("Run warden token show web to show the access token.");
  await new Promise<void>((resolve) => {
    const stop = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); resolve(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await web.close();
  return 0;
};
