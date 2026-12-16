#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dbPath, loadConfig, serviceLabel, wardenHome } from "../dist/config.js";
import { stableNodePath } from "../dist/node-path.js";
import { openDb } from "../dist/db.js";
import { publicCheckArgs, recoveryBaseline, verifyRecovery } from "../dist/recovery.js";
import { privateWrite } from "../dist/token-files.js";

const home = wardenHome();
const statePath = join(home, "reboot-baseline.json");
const reportPath = join(home, "reboot-report.json");
const script = fileURLToPath(import.meta.url);
const repo = dirname(dirname(script));
const boot = () => execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim();
const write = (path, value) => privateWrite(path, JSON.stringify(value, null, 2) + "\n");
const report = value => { write(reportPath, value); console.log(JSON.stringify(value)); };

try {
  const command = process.argv[2];
  if (command === "status") {
    console.log(existsSync(reportPath) ? readFileSync(reportPath, "utf8").trim() : "No reboot check is armed.");
  } else if (command === "arm" || command === "verify") {
    const currentBoot = boot();
    const db = openDb(dbPath(loadConfig()));
    try {
      if (command === "arm") {
        const baseline = recoveryBaseline(db, home, currentBoot);
        write(statePath, baseline);
        const label = serviceLabel("reboot-check");
        const path = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
        const xml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
        // Do not chmod the shared LaunchAgents directory through privateWrite.
        const { writeFileSync, chmodSync, mkdirSync } = await import("node:fs");
        mkdirSync(dirname(path), { recursive: true });
        const log = join(home, "logs", "reboot-check.log");
        if (!existsSync(log)) privateWrite(log, "");
        writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(stableNodePath())}</string><string>${xml(script)}</string><string>verify</string></array>
<key>EnvironmentVariables</key><dict><key>WARDEN_HOME</key><string>${xml(home)}</string></dict>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>60</integer><key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>\n`, { mode: 0o600 });
        chmodSync(path, 0o600);
        execFileSync("plutil", ["-lint", path], { stdio: "ignore" });
        const domain = `gui/${process.getuid()}`;
        spawnSync("launchctl", ["bootout", `${domain}/${label}`], { stdio: "ignore" });
        let loaded = false;
        for (let attempt = 0; attempt < 20; attempt++) {
          if (spawnSync("launchctl", ["bootstrap", domain, path], { stdio: "ignore" }).status === 0) { loaded = true; break; }
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        if (!loaded) throw new Error("The reboot check could not start.");
        report({ status: "awaiting_reboot", armedAt: baseline.armedAt, tokenFiles: Object.keys(baseline.tokens).length });
      } else {
        const baseline = JSON.parse(readFileSync(statePath, "utf8"));
        const old = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")) : null;
        if (old?.status === "passed" && old.boot === currentBoot) process.exit(0);
        const verified = verifyRecovery(baseline, db, home, currentBoot);
        if (!verified.reboot) process.exit(0);
        const services = [serviceLabel("server"), serviceLabel("proxy")].every(label => {
          const state = spawnSync("launchctl", ["print", `gui/${process.getuid()}/${label}`], { encoding: "utf8" });
          return state.status === 0 && /state = running/.test(state.stdout);
        });
        // after the shared token is retired, check the public path with the token of funnel.json "checkAgent".
        const funnel = JSON.parse(readFileSync(join(home, "funnel.json"), "utf8"));
        const check = spawnSync(process.execPath, [join(repo, "scripts", "check-funnel.mjs"), ...publicCheckArgs(funnel)], {
          encoding: "utf8", timeout: 120000, env: { ...process.env, WARDEN_HOME: home },
        });
        report({ status: verified.tokens && verified.audit && services && check.status === 0 ? "passed" : "failed",
          boot: currentBoot, checkedAt: new Date().toISOString(), ...verified, services, publicAuth: check.status === 0 });
      }
    } finally { db.close(); }
  } else throw new Error("Use warden service reboot arm, verify, or status.");
} catch {
  // Never include subprocess output or credentials in the report.
  console.error("The reboot check failed. Check the services and private runtime files.");
  process.exitCode = 1;
}
