#!/usr/bin/env node
// Phase 0 benchmark runner. Usage: npm run bench [-- --out <file>]
// Each measurement runs in its own node process, so the memory numbers do not mix.
// It uses a temp HOME and a temp WARDEN_HOME, synthetic data, and 127.0.0.1 on a random port. It prints one JSON object.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const dist = join(repo, "dist");
if (!existsSync(join(dist, "cli.js"))) { console.error("bench: dist/cli.js is missing. Run npm run build first."); process.exit(1); }

const outAt = process.argv.indexOf("--out");
const outFile = outAt >= 0 ? resolve(process.argv[outAt + 1] ?? "") : null;
if (outAt >= 0 && !process.argv[outAt + 1]) { console.error("bench: --out needs a file."); process.exit(1); }

const wardenHome = mkdtempSync("/tmp/warden-refactor-home.");
const fakeHome = mkdtempSync("/tmp/warden-refactor-benchhome.");
const liveHome = join(userInfo().homedir, ".config", "warden");
const under = (path, root) => path === root || path.startsWith(root + sep);
const real = (path) => { try { return realpathSync(path); } catch { return path; } };
if (under(real(wardenHome), real(liveHome)) || under(resolve(wardenHome), resolve(liveHome))) {
  console.error("bench: refusing to run in the live Warden home.");
  process.exit(1);
}

const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: fakeHome, WARDEN_HOME: wardenHome, TMPDIR: process.env.TMPDIR ?? "/tmp" };
const log = (text) => console.error(`[bench] ${text}`);

function runCase(name, args = []) {
  log(name + (args.length ? " " + args.join(" ") : ""));
  const result = spawnSync(process.execPath, ["--expose-gc", join(here, "cases.mjs"), name, ...args], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 });
  if (result.status !== 0) {
    log(`${name} failed: ${(result.stderr ?? "").split("\n").filter(Boolean).slice(-3).join(" | ")}`);
    return { error: `exit ${result.status ?? result.signal}` };
  }
  try { return JSON.parse(result.stdout.trim().split("\n").pop()); } catch { return { error: "no JSON output" }; }
}

/** Wall time and peak memory of a short command, from /usr/bin/time. The median of the runs. */
function timeCommand(args, runs = 7) {
  const flag = process.platform === "darwin" ? "-l" : "-v";
  const walls = [], rss = [];
  for (let n = 0; n < runs; n++) {
    const start = process.hrtime.bigint();
    const result = spawnSync("/usr/bin/time", [flag, process.execPath, ...args], { env, encoding: "utf8" });
    walls.push(Number(process.hrtime.bigint() - start) / 1e6);
    if (result.status !== 0) return { error: `exit ${result.status}` };
    const mac = /(\d+)\s+maximum resident set size/.exec(result.stderr);
    const linux = /Maximum resident set size \(kbytes\): (\d+)/.exec(result.stderr);
    if (mac) rss.push(Number(mac[1]) / 1048576); else if (linux) rss.push(Number(linux[1]) / 1024);
  }
  const median = (list) => list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null;
  const round = (value) => value === null ? null : Math.round(value * 10) / 10;
  return { wall_ms_median: round(median(walls)), max_rss_mb_median: round(median(rss)), runs };
}

let exit = 0;
try {
  const git = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" });
  const result = {
    note: "Single runs on one machine with synthetic data and a fake resolver (no network). Order-of-magnitude evidence, not a guarantee.",
    date: new Date().toISOString(),
    commit: git.status === 0 ? git.stdout.trim() : null,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    startup: {},
  };
  log("startup: node -e 0, warden --version");
  result.startup.bare_node = timeCommand(["-e", "0"]);
  result.startup.warden_version = timeCommand([join(dist, "cli.js"), "--version"]);
  result.import_app = runCase("import", ["app.js"]);
  result.import_cli = runCase("import", ["cli.js"]);
  result.open_db = runCase("open-db");
  result.audit_append = runCase("audit-append");
  result.audit_verify_50k = runCase("audit-verify", ["50000"]);
  result.audit_verify_100k = runCase("audit-verify", ["100000"]);
  result.ask_in_process = runCase("ask");
  result.mcp_http = runCase("mcp-http");
  result.mcp_sessions = runCase("mcp-sessions", ["200"]);
  result.audit_append_100k_tight = runCase("append-rss", ["100000", "tight"]);
  result.audit_append_100k_yield = runCase("append-rss", ["100000", "yield"]);
  const text = JSON.stringify(result, null, 2);
  if (outFile) { writeFileSync(outFile, text + "\n"); log(`saved ${outFile}`); }
  console.log(text);
} catch (error) {
  console.error(`bench: ${error?.message ?? error}`);
  exit = 1;
} finally {
  rmSync(wardenHome, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
}
process.exit(exit);
