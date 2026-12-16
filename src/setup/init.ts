/** The first part of setup: the data folder, config.yaml and the database. It replaces the old init command. */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { stringify } from "yaml";
import { parseConfig } from "../config.js";
import { open, tailscaleIp } from "../cli/shared.js";
import { paths } from "./paths.js";

export interface InitOptions {
  /** The subject name: the person Warden protects. */
  name: string;
  aliases?: string[];
  /** Bind 127.0.0.1 only and do not ask Tailscale for its address. */
  noTailscale?: boolean;
  /** The MCP port for a new config (default 7410). */
  port?: string | number;
  /** A new config runs the dashboard as a service (web.service: true). An existing config stays as it is. */
  webService?: boolean;
}

/**
 * Create the data folder, a 0600 config.yaml (only when none exists) and the database.
 * An existing config stays as it is. scripts/setup.mjs, the interactive setup and tests call this.
 */
export function initHome(opts: InitOptions, io: { out(s: string): void; err(s: string): void }): void {
  if (!opts.name) throw new Error("Setup needs --name <subject name>.");
  const port = opts.port === undefined ? 7410 : Number(opts.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port needs a port from 1024 to 65535.");
  const home = paths.home();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const cfgPath = paths.config(home);
  if (!existsSync(cfgPath)) {
    const ts = opts.noTailscale ? null : tailscaleIp();
    if (!ts) io.err("Tailscale address not found: Warden binds 127.0.0.1 only.");
    const cfg = { bind: ts ? ["127.0.0.1", ts] : ["127.0.0.1"], port, subject: { name: opts.name, aliases: opts.aliases ?? [] },
      ...(opts.webService ? { web: { service: true } } : {}) };
    parseConfig(stringify(cfg));
    writeFileSync(cfgPath, stringify(cfg), { mode: 0o600, flag: "wx" });
    chmodSync(cfgPath, 0o600);
  } else {
    io.out(`Config exists, not changed: ${cfgPath}`);
  }
  const { app } = open();
  try {
    io.out(`Database ready. ${app.vault.all().length} resources. Next: "warden vault set <key> <value>" and "warden agent add <id>".`);
  } finally { app.close(); }
}
