#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const home = process.env.WARDEN_HOME ?? join(homedir(), ".config", "warden");
const log = (message) => console.error(`${new Date().toISOString()} ${message}`);
// Consecutive "clearly off" checks, kept across the 60 s launchd runs.
const stateFile = join(home, "funnel-watchdog.json");
const readOffCount = () => { try { return JSON.parse(readFileSync(stateFile, "utf8")).offCount ?? 0; } catch { return 0; } };
const writeOffCount = (offCount) => writeFileSync(stateFile, JSON.stringify({ offCount }));
try {
  const config = JSON.parse(readFileSync(join(home, "funnel.json"), "utf8"));
  const url = new URL(config.publicOrigin);
  const port = url.port || "443";
  let current;
  try {
    current = JSON.parse(execFileSync("tailscale", ["funnel", "status", "--json"], { encoding: "utf8", timeout: 10000 }));
  } catch (error) {
    // A stalled or failing status check says nothing about the Funnel, so leave it alone.
    log(`Funnel status check failed (${error.code ?? error.message}); skipping re-apply.`);
    process.exit(0);
  }
  const key = `${url.hostname}:${port}`;
  const target = `http://127.0.0.1:${config.port}`;
  const proxy = current.Web?.[key]?.Handlers?.["/"]?.Proxy;
  if (current.TCP?.[port] && proxy !== target) throw new Error("The requested Funnel port already serves another app.");
  if (proxy !== target || !current.AllowFunnel?.[key]) {
    const offCount = readOffCount() + 1;
    writeOffCount(offCount);
    if (offCount < 2) {
      log(`Funnel looks off (check ${offCount} of 2); waiting for the next check.`);
    } else {
      // Confirm the authenticated proxy is up before exposing it.
      const probe = await fetch(target + "/mcp", { signal: AbortSignal.timeout(3000) });
      if (probe.status !== 401) throw new Error("The proxy did not reject an unauthenticated request.");
      log("Funnel off on 2 checks in a row; re-applying.");
      execFileSync("tailscale", ["funnel", "--bg", `--https=${port}`, target], { stdio: "inherit", timeout: 20000 });
      writeOffCount(0);
    }
  } else if (readOffCount() !== 0) writeOffCount(0);
} catch (error) { log(error.message); process.exitCode = 1; }
