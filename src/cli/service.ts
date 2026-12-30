/** warden service: the background services, the foreground server and the reboot check. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { buildApp } from "../app.js";
import { loadConfig, loadEnv, type Config } from "../config.js";
import { openDb } from "../db.js";
import { isTailnetIPv4, startHttp } from "../http.js";
import { WhatsAppSource } from "../messages/whatsapp.js";
import { JevResolver } from "../resolver/jev.js";
import { purposeCheckRecorder } from "../runtime/purpose-check-file.js";
import { paths } from "../setup/paths.js";
import { inspectBridge, startBridgeService, stopBridgeService, type BridgeService } from "../setup/bridge-service.js";
import { launchdPlistPath, systemdOwnership } from "../setup/services.js";
import { TRUSTED_UPSTREAMS } from "../upstream/trust.js";
import { renderServices, type ServiceRow } from "./list-views.js";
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

function serviceRow(source: string, state: string, pid?: string, fix = "warden service start"): ServiceRow {
  if (state === "running") return { source, status: "ok", detail: pid ? `running (pid ${pid})` : "running" };
  if (["starting", "activating", "deactivating", "reloading"].includes(state)) return { source, status: "info", detail: state };
  return { source, status: state === "failed" ? "fail" : "warn", detail: state, fix };
}

const missingServer: ServiceRow = { source: "Server", status: "fail", detail: "not installed", fix: "warden setup" };

/** Setup always writes the server unit. The dashboard unit is optional. */
function systemd(cmd: ServiceAction, io: IO): number {
  const ui = cmd === "status" && io.ui?.tty ? io.ui : undefined;
  const rows: ServiceRow[] = [];
  const units: { unit: string; source: string }[] = [];
  for (const name of ["server", "web"]) {
    const label = paths.serviceLabel(name);
    const source = name === "server" ? "Server" : "Dashboard";
    const owner = systemdOwnership(label, paths.home());
    if (owner === "other") {
      const detail = `${label} belongs to another Warden install. Check WARDEN_HOME and WARDEN_SERVICE_PREFIX.`;
      if (ui) io.out(renderServices(ui, [{ source, status: "fail", detail }]).join("\n"));
      else io.err(detail);
      return 1;
    }
    if (owner === "ours") units.push({ unit: label + ".service", source });
    else if (name === "server") {
      if (ui) io.out(renderServices(ui, [missingServer]).join("\n"));
      else io.err("Run warden setup first.");
      return 1;
    }
  }
  // Keep the journal out of status output. Check each unit so one failure cannot hide another unit's state.
  const options = cmd === "status" ? ["--no-pager", "--lines=0"] : [];
  let failed = false;
  for (const { unit, source } of cmd === "stop" ? units.toReversed() : units) {
    const result = spawnSync("systemctl", ["--user", cmd, ...options, unit], {
      encoding: "utf8", ...(ui ? { env: { ...process.env, LC_ALL: "C", SYSTEMD_COLORS: "0" } } : {}),
    });
    if (!ui && result.stdout) io.out(result.stdout.trimEnd());
    // Exit 3 with a report means inactive. A stopped service is not a command error.
    const inactive = cmd === "status" && result.status === 3 && result.stdout && !result.stderr;
    if (result.status !== 0 && !inactive) {
      failed = true;
      const detail = result.error?.message ?? (result.stderr?.trim() || `systemctl --user ${cmd} ${unit} failed.`);
      if (ui) rows.push({ source, status: "fail", detail, fix: result.status === 4 ? "warden setup" : "warden doctor service" });
      else io.err(detail);
    } else if (ui) {
      const pid = result.stdout?.match(/Main PID:\s+(\d+)/)?.[1];
      const active = result.stdout?.match(/Active:\s+(\w+)(?:\s+\(([^)]+)\))?(?:\s+\(Result: ([^)]+)\))?/);
      if (active?.[1] === "activating" && active[2] === "auto-restart") {
        const detail = active[3] ? `auto-restart (${active[3]})` : "auto-restart";
        rows.push({ source, status: "fail", detail, fix: "warden doctor service" });
        continue;
      }
      const state = active?.[1] === "active" ? active[2] ?? "running" : active?.[1];
      rows.push(serviceRow(source, state === "inactive" ? "stopped" : state ?? (inactive ? "stopped" : "running"), pid));
    }
  }
  if (ui) io.out(renderServices(ui, rows).join("\n"));
  return failed ? 1 : 0;
}

/** start, stop, restart and status of the launchd services. */
async function launchd(cmd: ServiceAction, rest: string[], { io }: Ctx): Promise<number> {
  const domain = `gui/${process.getuid!()}`;
  // the reader restarts too, unless --no-reader. Without valid Full Disk Access, macOS asks again at each reader start.
  const withReader = !(cmd === "restart" && rest.includes("--no-reader"));
  const readerLabel = paths.serviceLabel("whatsapp");
  const serverLabel = paths.serviceLabel("server");
  const ui = cmd === "status" && io.ui?.tty ? io.ui : undefined;
  const rows: ServiceRow[] = [];
  const server = { label: serverLabel, source: "Server" };
  const reader = { label: readerLabel, source: "WhatsApp reader" };
  // Only the terminal status includes the optional dashboard. Keep the legacy service order for all other calls.
  const labels = ui ? [server, { label: paths.serviceLabel("web"), source: "Dashboard" }, reader] : withReader ? [reader, server] : [server];
  labels.push({ label: paths.serviceLabel("proxy"), source: "Proxy" }, { label: paths.serviceLabel("funnel"), source: "Funnel" }, { label: paths.serviceLabel("bridge"), source: "Bridge" });
  const bridgeLabel = paths.serviceLabel("bridge");
  // launchd can also have its job without the file. One answer of launchd counts for the whole command.
  let answer: BridgeService | undefined;
  const bridge = () => answer ??= inspectBridge(bridgeLabel, paths.home());
  // A Mac that only gives WhatsApp to Hosted Warden has the bridge and no server.
  const bridgeOnly = !existsSync(launchdPlistPath(serverLabel)) && (bridge().file === "ours" || bridge().loaded === "ours");
  /** A folder that Warden cannot check can be there. */
  const hadBridge = () => { try { return lstatSync(join(paths.home(), "bridge"), { throwIfNoEntry: false }) !== undefined; } catch { return true; } };
  let failed = false;
  const each = async ({ label, source }: { label: string; source: string }): Promise<void> => {
    const path = launchdPlistPath(label);
    // Without an answer, only a Warden folder that had a bridge can have a bridge job without a file.
    const bridgeHere = () => label === bridgeLabel && (bridge().file !== "none" || bridge().loaded === "ours" || (bridge().loaded === "unknown" && hadBridge()));
    if (!existsSync(path) && !bridgeHere()) {
      if (label === serverLabel && !bridgeOnly) {
        if (ui) rows.push(missingServer);
        else io.err("Run warden setup first.");
        failed = true;
      }
      return;
    }
    // Another Warden folder can have its own bridge with this label, in the file or only in launchd.
    if (label === bridgeLabel) {
      const problem = (detail: string): void => {
        if (ui) rows.push({ source, status: "fail", detail });
        else io.err(detail);
        failed = true;
      };
      const foreign = `${label} belongs to another Warden install. Check WARDEN_HOME and WARDEN_SERVICE_PREFIX.`;
      if (cmd === "status") {
        // One answer of launchd gives the owner and the state, so the two always agree.
        const { job, owner, problem: reason } = bridge();
        if (owner !== "ours") return problem(reason || foreign);
        const state = job.state === "loaded" ? job.detail ?? "loaded" : "not loaded";
        if (ui) rows.push(serviceRow(source, state, job.pid?.toString()));
        else io.out(`${label}: ${state}${job.pid === null ? "" : ` (pid ${job.pid})`}`);
        return;
      } else {
        // These hold the lock of the label from the check of the owner until launchd confirms the change.
        try {
          const done = cmd === "stop" ? await stopBridgeService(label, paths.home()) : await startBridgeService(label, paths.home(), cmd === "restart");
          // "none": the job ended by itself, and there is no file.
          if (!done && inspectBridge(label, paths.home()).owner !== "none") problem(foreign);
        } catch (error) { problem((error as Error).message); }
        return;
      }
    }
    // setup writes the server plist with RunAtLoad false while it waits for the API key. Starting it turns that back on.
    if (cmd !== "status" && cmd !== "stop" && readFileSync(path, "utf8").includes("<key>RunAtLoad</key><false/>")) {
      writeFileSync(path, readFileSync(path, "utf8").replace("<key>RunAtLoad</key><false/>", "<key>RunAtLoad</key><true/>"), { mode: 0o600 });
    }
    const current = spawnSync("launchctl", ["print", `${domain}/${label}`], { encoding: "utf8" });
    if (cmd === "status") {
      const state = current.stdout?.match(/state = ([^\n]+)/)?.[1] ?? "not loaded";
      const pid = current.stdout?.match(/pid = (\d+)/)?.[1];
      if (ui && current.error) rows.push({ source, status: "fail", detail: current.error.message, fix: "warden doctor service" });
      else if (ui && label === paths.serviceLabel("funnel") && current.status === 0 && !["running", "starting", "failed"].includes(state.trim())) {
        rows.push({ source, status: "info", detail: "runs every minute" });
      } else if (ui) rows.push(serviceRow(source, state.trim(), pid, label === paths.serviceLabel("web") ? "warden setup --dashboard" : undefined));
      else io.out(`${label}: ${state}${pid ? ` (pid ${pid})` : ""}`);
      return;
    }
    // A loaded service restarts in place: no unload, no new launchd registration.
    if (cmd === "restart" && current.status === 0) {
      if (spawnSync("launchctl", ["kickstart", "-k", `${domain}/${label}`], { stdio: "ignore" }).status === 0) return;
    }
    if (cmd === "stop" || cmd === "restart") {
      if (current.status === 0) execFileSync("launchctl", ["bootout", `${domain}/${label}`]);
    }
    // A job that login loaded with RunAtLoad false is loaded but not running. Start it in place.
    if (cmd === "start" && current.status === 0 && !/state = running/.test(current.stdout ?? "")) {
      if (spawnSync("launchctl", ["kickstart", `${domain}/${label}`], { stdio: "ignore" }).status === 0) return;
    }
    if (cmd !== "stop" && (cmd === "restart" || current.status !== 0)) {
      let loaded = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        if (spawnSync("launchctl", ["bootstrap", domain, path], { stdio: "ignore" }).status === 0) { loaded = true; break; }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (!loaded) throw new Error(`launchd could not load ${label}.`);
    }
  };
  for (const item of cmd === "stop" ? labels.toReversed() : labels) await each(item);
  if ((cmd === "restart" || cmd === "start") && withReader && existsSync(launchdPlistPath(readerLabel))) {
    io.out("If macOS asks \"warden-whatsapp-reader would like to access data from other apps\", its Full Disk Access is missing or stale. Run warden doctor.");
  }
  if (cmd === "status" && existsSync(paths.funnelFile())) {
    const result = spawnSync("tailscale", ["funnel", "status"], { encoding: "utf8" });
    if (ui) rows.push({ source: "Tailscale Funnel", status: result.status === 0 ? "info" : "fail",
      detail: (result.stdout?.trim() || result.stderr?.trim() || "No status available.").split("\n") });
    else io.out(result.stdout.trim());
    if (result.status !== 0) failed = true;
    // the shared Funnel token is legacy. Never print a token.
    try {
      const retired = (JSON.parse(readFileSync(paths.funnelFile(), "utf8")) as { legacyToken?: unknown }).legacyToken === false;
      const detail = `Shared Funnel token: legacy, ${retired ? "retired" : "enabled"}. Use one token per agent (see "Public access through Funnel" in docs/reference.md).`;
      if (ui) rows.push({ source: "Funnel token", status: "info", detail });
      else io.out(detail);
    } catch { /* funnel.json is unreadable: skip the line */ }
  }
  if (ui) io.out(renderServices(ui, rows).join("\n"));
  return failed ? 1 : 0;
}

/**
 * A request that finishes with no later call, such as an expired one, still loses its stored content. Only the service
 * runs this, now and each minute, so a short command creates no timer and changes no request. Returns the stop.
 */
export function sweepFinished(pending: { sweep(): void }): () => void {
  const sweep = () => { try { pending.sweep(); } catch { /* The next run tries again. */ } };
  sweep();
  const timer = setInterval(sweep, 60_000);
  timer.unref();
  return () => clearInterval(timer);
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
    onResult: purposeCheckRecorder(paths.purposeCheck(), io.err),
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
  const stopSweep = sweepFinished(app.pending);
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
  } finally { stopSweep(); clearInterval(hourly); await http.close(); }
  return 0;
}
