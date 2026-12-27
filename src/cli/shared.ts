/** What every command file shares: the IO shape, the one open() helper, Tailscale lookups and config writes. */
import { execFileSync, spawnSync } from "node:child_process";
import { buildApp, type App } from "../app.js";
import { loadConfig, type Config } from "../config.js";
import { openDb } from "../db.js";
import { TAILNET_CALLBACK_PORT } from "../google/redirect.js";
import { isTailnetIPv4 } from "../http.js";
import { localPorts } from "../ports/local.js";
import { ResolverUnavailableError, type Resolver } from "../types.js";
import { trustOf } from "../upstream/trust.js";
import { paths } from "../setup/paths.js";
import type { InStream } from "./prompts.js";
import type { Ui } from "./ui.js";

export type IO = {
  out(s: string): void; err(s: string): void; prompt?(question: string, signal?: AbortSignal): Promise<string>;
  /** Nobody can answer here. A command then never reads a hidden prompt. */
  noInput?: boolean;
  /** The terminal of a hidden prompt. Without it, the prompt uses stderr. */
  ui?: Ui;
  in?: InStream;
  /** Tests replace the browser and the network for warden granola connect and warden notion connect. */
  openUrl?(url: string): void | Promise<void>; fetch?: typeof fetch;
};

/** A command returns this when the words do not name a command. runCli then prints the Unknown command line and the usage. */
export const UNKNOWN = Symbol("unknown command");

/** What runCli gives each command. openManaged opens the app once per call and runCli closes it at the end. */
export interface Ctx {
  io: IO;
  openManaged: () => { config: Config; app: App };
  apps: App[];
}

/** One noun: it gets the action word and the remaining words. */
export type Command = (sub: string | undefined, rest: string[], ctx: Ctx) => Promise<number | typeof UNKNOWN>;

/** a running Warden sees the change in a few seconds and tells its MCP clients. */
export const TOOL_SET_HINT = "Connected MCP clients get the new tool list automatically. A client that ignores tools/list_changed must reconnect to see the change.";

export const offline: Resolver = {
  async score() {
    throw new ResolverUnavailableError("offline");
  },
  async checkPurpose() {
    throw new ResolverUnavailableError("offline");
  },
};

/** The Tailscale CLI can take several seconds to answer under launchd, for example right after login. */
export const TAILSCALE_TIMEOUT_MS = 15_000;

export function tailscaleIp(): string | null {
  try {
    const ip = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: TAILSCALE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n")[0];
    return ip && isTailnetIPv4(ip) ? ip : null;
  } catch {
    return null;
  }
}

/** the running process reads the trust keys again at each decision. A revoke needs no restart; a grant does. */
export const liveTrust = () => trustOf(loadConfig());

/**
 * The single place where a CLI command opens the config and the database. The refactor's openContext()
 * (refactor-plan/paths-port.md, section 4) has the same body. Phase 6 swaps the data commands over to it.
 */
export function open(): { config: Config; app: App } {
  const config = loadConfig();
  return { config, app: buildApp(config, openDb(paths.db(config)), offline, undefined, { readTrust: liveTrust }) };
}

export async function stdinPrompt(question: string, signal?: AbortSignal): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return await (signal ? rl.question(question, { signal }) : rl.question(question)); } finally { rl.close(); }
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function tailscaleDnsName(): string | null {
  try {
    const status = JSON.parse(execFileSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: TAILSCALE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] })) as { Self?: { DNSName?: string } };
    return status.Self?.DNSName?.replace(/\.$/, "") || null;
  } catch { return null; }
}
export function tailscaleServeStatus(): unknown {
  try { return JSON.parse(execFileSync("tailscale", ["serve", "status", "--json"], { encoding: "utf8", timeout: TAILSCALE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] })); }
  catch { return null; }
}
/** The callback route must exist on the tailnet HTTPS port, with Funnel off. */
export function serveRoute(status: unknown, host: string, port = 7410, httpsPort = TAILNET_CALLBACK_PORT): { found: boolean; funnel: boolean } {
  const s = status as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
    AllowFunnel?: Record<string, unknown>; TCP?: Record<string, { HTTPS?: boolean }> } | null;
  const key = `${host}:${httpsPort}`;
  return {
    found: validCallbackHost(host) && s?.Web?.[key]?.Handlers?.["/oauth/google/callback"]?.Proxy === `http://127.0.0.1:${port}/oauth/google/callback`
      && (s.TCP?.[String(httpsPort)] === undefined || s.TCP[String(httpsPort)]!.HTTPS === true),
    funnel: Boolean(s?.AllowFunnel?.[key]),
  };
}
export function validCallbackHost(host: string): boolean {
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(host) && host.length <= 253;
}
export function writeConfigValue(path: string[], value: string | boolean): void {
  localPorts().configProvider.updateSync(null, [{ op: "set", path, value }], "cli");
}

/** The --paste sign-in of Granola and Notion: the owner pastes the callback address instead of a browser redirect. */
export function pasteDeps(config: Config, paste: boolean, io: IO) {
  return paste
    ? { paste: true, pasteRedirectUri: `http://127.0.0.1:${config.email.paste_port}/callback`, prompt: io.prompt ?? stdinPrompt }
    : {};
}

/** Open a sign-in page in the browser of this computer. Tests replace it through io.openUrl. */
export function browserOpener(io: IO): (url: string) => void | Promise<void> {
  return io.openUrl ?? ((url: string) => {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    spawnSync(opener, [url], { stdio: "ignore" });
  });
}
