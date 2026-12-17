/** warden service: the background services, the foreground server and the reboot check. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { buildApp } from "../app.js";
import { loadConfig, loadEnv, type Config } from "../config.js";
import { openDb } from "../db.js";
import { isTailnetIPv4, startHttp } from "../http.js";
import { WhatsAppSource } from "../messages/whatsapp.js";
import { MEMORY_LABEL, memoryServiceState } from "../memory/service.js";
import { JevResolver } from "../resolver/jev.js";
import { paths } from "../setup/paths.js";
import { launchdPlistPath, systemdOwnership } from "../setup/services.js";
import { TRUSTED_UPSTREAMS } from "../upstream/trust.js";
import { liveTrust, tailscaleIp, UNKNOWN, type Command, type Ctx, type IO } from "./shared.js";

export function serveConfig(config: Config, currentIp: string | null, io: IO): Config {
  if (currentIp !== null && !isTailnetIPv4(currentIp)) throw new Error("Invalid Tailscale IPv4 address.");
  const configured = config.bind.filter((address) => address !== "127.0.0.1");
  if (currentIp === null) {
    io.err("Tailscale is down. Warden binds 127.0.0.1 only.");
    return { ...config, bind: ["127.0.0.1"] };
  }
  if (configured.some((address) => address !== currentIp)) {
    throw new Error(`The Tailscale address changed. Set bind to ["127.0.0.1", "${currentIp}"] in config.yaml.`);
  }
  return { ...config, bind: ["127.0.0.1", currentIp] };
}

export const service: Command = async (sub, rest, ctx) => {
  if (sub === "serve" && !rest.length) return await serve(ctx);
  if (sub === "reboot") {
    if (!["arm", "verify", "status"].includes(rest[0] ?? "") || rest.length !== 1) return UNKNOWN;
    const result = spawnSync(process.execPath, [paths.script("check-reboot.mjs"), rest[0]!], { stdio: "inherit" });
    return result.status ?? 1;
  }
  if ((sub === "restart" && rest.every((a) => a === "--no-reader")) ||
      ((sub === "start" || sub === "stop" || sub === "status") && !rest.length)) {
    return platform() === "linux" ? systemd(sub, ctx.io) : launchd(sub, rest, ctx);
  }
  return UNKNOWN;
};

type ServiceAction = "start" | "stop" | "restart" | "status";

/** Setup always writes the server unit. The dashboard unit is optional. */
function systemd(cmd: ServiceAction, io: IO): number {
  const units: string[] = [];
  for (const name of ["server", "web"]) {
    const label = paths.serviceLabel(name);
    const owner = systemdOwnership(label, paths.home());
    if (owner === "other") {
      io.err(`${label} belongs to another Warden install. Check WARDEN_HOME and WARDEN_SERVICE_PREFIX.`);
      return 1;
    }
    if (owner === "ours") units.push(label + ".service");
    else if (name === "server") {
      io.err("Run warden setup first.");
      return 1;
    }
  }
  // Keep the journal out of status output. Check each unit so one failure cannot hide another unit's state.
  const options = cmd === "status" ? ["--no-pager", "--lines=0"] : [];
  let failed = false;
  for (const unit of cmd === "stop" ? units.toReversed() : units) {
    const result = spawnSync("systemctl", ["--user", cmd, ...options, unit], { encoding: "utf8" });
    if (result.stdout) io.out(result.stdout.trimEnd());
    if (result.status === 0) continue;
    // An inactive unit has exit code 3 and a complete status report on stdout. Like launchd status, a stopped unit is not an error.
    if (cmd === "status" && result.status === 3 && result.stdout && !result.stderr) continue;
    failed = true;
    io.err(result.error?.message ?? (result.stderr?.trim() || `systemctl --user ${cmd} ${unit} failed.`));
  }
  return failed ? 1 : 0;
}

/** start, stop, restart and status of the launchd services. */
async function launchd(cmd: ServiceAction, rest: string[], { io }: Ctx): Promise<number> {
  const domain = `gui/${process.getuid!()}`;
  // the reader restarts too, unless --no-reader. Without valid Full Disk Access, macOS asks again at each reader start.
  const withReader = !(cmd === "restart" && rest.includes("--no-reader"));
  const readerLabel = paths.serviceLabel("whatsapp");
  const serverLabel = paths.serviceLabel("server");
  const labels = [readerLabel, serverLabel, paths.serviceLabel("proxy"), paths.serviceLabel("funnel")]
    .filter((l) => withReader || l !== readerLabel);
  let failed = false;
  for (const label of cmd === "stop" ? labels.toReversed() : labels) {
    const path = launchdPlistPath(label);
    if (!existsSync(path)) { if (label === serverLabel) { io.err("Run warden setup first."); failed = true; } continue; }
    // setup writes the server plist with RunAtLoad false while it waits for the API key. Starting it turns that back on.
    if (cmd !== "status" && cmd !== "stop" && readFileSync(path, "utf8").includes("<key>RunAtLoad</key><false/>")) {
      writeFileSync(path, readFileSync(path, "utf8").replace("<key>RunAtLoad</key><false/>", "<key>RunAtLoad</key><true/>"), { mode: 0o600 });
    }
    const current = spawnSync("launchctl", ["print", `${domain}/${label}`], { encoding: "utf8" });
    if (cmd === "status") {
      const state = current.stdout?.match(/state = ([^\n]+)/)?.[1] ?? "not loaded";
      const pid = current.stdout?.match(/pid = (\d+)/)?.[1];
      io.out(`${label}: ${state}${pid ? ` (pid ${pid})` : ""}`);
      continue;
    }
    // A loaded service restarts in place: no unload, no new launchd registration.
    if (cmd === "restart" && current.status === 0) {
      if (spawnSync("launchctl", ["kickstart", "-k", `${domain}/${label}`], { stdio: "ignore" }).status === 0) continue;
    }
    if (cmd === "stop" || cmd === "restart") {
      if (current.status === 0) execFileSync("launchctl", ["bootout", `${domain}/${label}`]);
    }
    // A job that login loaded with RunAtLoad false is loaded but not running. Start it in place.
    if (cmd === "start" && current.status === 0 && !/state = running/.test(current.stdout ?? "")) {
      if (spawnSync("launchctl", ["kickstart", `${domain}/${label}`], { stdio: "ignore" }).status === 0) continue;
    }
    if (cmd !== "stop" && (cmd === "restart" || current.status !== 0)) {
      let loaded = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        if (spawnSync("launchctl", ["bootstrap", domain, path], { stdio: "ignore" }).status === 0) { loaded = true; break; }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (!loaded) throw new Error(`launchd could not load ${label}.`);
    }
  }
  if ((cmd === "restart" || cmd === "start") && withReader && existsSync(launchdPlistPath(readerLabel))) {
    io.out("If macOS asks \"warden-whatsapp-reader would like to access data from other apps\", its Full Disk Access is missing or stale. Run warden doctor.");
  }
  // the memory watcher is a separate job. Status shows it. start, stop and restart leave it alone.
  if (cmd === "status") io.out(`${MEMORY_LABEL}: ${memoryServiceState(homedir(), process.getuid!(), (c, a) => spawnSync(c, a, { encoding: "utf8" }))}`);
  if (cmd === "status" && existsSync(paths.funnelFile())) {
    const result = spawnSync("tailscale", ["funnel", "status"], { encoding: "utf8" });
    io.out(result.stdout.trim());
    if (result.status !== 0) failed = true;
    // the shared Funnel token is legacy. Never print a token.
    try {
      const retired = (JSON.parse(readFileSync(paths.funnelFile(), "utf8")) as { legacyToken?: unknown }).legacyToken === false;
      io.out(`Shared Funnel token: legacy, ${retired ? "retired" : "enabled"}. Use one token per agent (see "Public access through Funnel" in docs/reference.md).`);
    } catch { /* funnel.json is unreadable: skip the line */ }
  }
  return failed ? 1 : 0;
}

/** The MCP server in the foreground. The server service runs this. */
async function serve({ io, apps }: Ctx): Promise<number> {
  loadEnv();
  const config = serveConfig(loadConfig(), tailscaleIp(), io);
  const apiKey = loadEnv().peek("OPENROUTER_API_KEY");
  if (!apiKey) throw new Error(`OPENROUTER_API_KEY is missing. Put it in ${paths.env()}`);
  const resolver = new JevResolver({
    apiKey,
    baseUrl: config.jev.base_url,
    model: config.jev.model,
    timeoutMs: config.jev.timeout_ms,
    subject: config.subject,
  });
  const app = buildApp(config, openDb(paths.db(config)), resolver, undefined, { readTrust: liveTrust });
  apps.push(app);
  // audit a trust grant or revoke made while Warden was stopped.
  const trust = app.trust.state();
  for (const upstream of TRUSTED_UPSTREAMS) if (trust[upstream]) io.out(`${upstream}: trusted: changes auto-accepted.`);
  if (app.messageSource instanceof WhatsAppSource) {
    const check = await app.messageSource.check();
    io.err(check.ok ? `WhatsApp source: available (${check.chats} chats).` :
      `WhatsApp source: not available (${check.cause}). The vault tools still work. Run warden whatsapp check.`);
  }
  io.out(`Email: ${app.emailAccounts.list().length} account(s).`);
  const recheck = async () => {
    for (const account of app.emailAccounts.list()) {
      try { await app.emailEnsureReady(account); }
      catch { /* The gate logs each check. Report durable blocked status below. */ }
      const current = app.emailAccounts.get(account.id);
      if (current) (current.status === "ok" ? io.out : io.err)(`${current.id}: ${current.status}${current.status_detail ? `: ${current.status_detail}` : ""}`);
    }
  };
  await recheck();
  const http = await startHttp(app, config);
  const hourly = setInterval(() => { void recheck().catch(() => io.err("The email check failed.")); }, 3_600_000);
  hourly.unref();
  for (const u of http.urls) io.out(`Warden listens on ${u}`);
  try {
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        void http.close().then(resolve, reject);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } finally { clearInterval(hourly); await http.close(); }
  return 0;
}
