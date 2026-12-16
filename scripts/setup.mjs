#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: {
  help: { type: "boolean" }, name: { type: "string" }, agent: { type: "string" },
  "api-key-file": { type: "string" }, "funnel-port": { type: "string" },
  "no-install": { type: "boolean" }, "no-service": { type: "boolean" },
  "no-prompt": { type: "boolean" }, "replace-command": { type: "boolean" },
  "owner-approval": { type: "boolean" },
  "bin-dir": { type: "string" }, "client-rules": { type: "boolean" }, port: { type: "string" },
  interactive: { type: "boolean" }, "no-interactive": { type: "boolean" }, skip: { type: "string", multiple: true },
  defaults: { type: "boolean" },
} });
// an npm install ships dist/ and no src/. It needs no npm ci and no build.
const packaged = existsSync(join(repo, "dist", "cli.js")) && !existsSync(join(repo, "src"));
const home = resolve(process.env.WARDEN_HOME ?? join(homedir(), ".config", "warden"));
const bin = join(values["bin-dir"] ? resolve(values["bin-dir"]) : join(homedir(), ".local", "bin"), "warden");
const defaultHome = resolve(join(homedir(), ".config", "warden"));
const prefix = process.env.WARDEN_SERVICE_PREFIX?.trim() || "";
let node = process.execPath;
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const privateWrite = (path, content) => { writeFileSync(path, content, { mode: 0o600 }); chmodSync(path, 0o600); };
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: repo, env: process.env, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} failed.`);
};

async function prompt(question, secret = false) {
  if (values["no-prompt"] || !process.stdin.isTTY) throw new Error("Supply --name or --api-key-file, or run setup in a terminal.");
  process.stdout.write(question);
  const rl = createInterface({ input: process.stdin, terminal: false });
  if (secret) execFileSync("stty", ["-echo"], { stdio: "inherit" });
  try { return (await rl.question("")).trim(); }
  finally { if (secret) { execFileSync("stty", ["echo"], { stdio: "inherit" }); process.stdout.write("\n"); } rl.close(); }
}

function installCommand() {
  mkdirSync(dirname(bin), { recursive: true });
  if (existsSync(bin)) {
    const own = !lstatSync(bin).isSymbolicLink() && readFileSync(bin, "utf8").includes("# Warden MCP command");
    // a second install must not take over the command of another checkout or another WARDEN_HOME.
    if (own && !values["replace-command"] && !readFileSync(bin, "utf8").includes(quote(join(repo, "dist", "cli.js")))) {
      throw new Error(`${bin} runs another Warden checkout. Use --bin-dir for a second install, or --replace-command to point it here.`);
    }
    const linked = lstatSync(bin).isSymbolicLink() && realpathSync(bin) === join(repo, "dist", "cli.js");
    if (!own && !linked) {
      if (!values["replace-command"]) throw new Error("Another command owns ~/.local/bin/warden. Use --replace-command to preserve it as warden-map.");
      if (existsSync(bin + "-map")) throw new Error("warden-map already exists. Resolve the command conflict first.");
      renameSync(bin, bin + "-map");
      console.log("Preserved the previous command as warden-map.");
    } else if (linked) renameSync(bin, bin + ".previous-link");
  }
  // pin a custom WARDEN_HOME and service prefix, so the command never falls back to the default install.
  const pins = [home !== defaultHome ? `export WARDEN_HOME=${quote(home)}\n` : "", prefix ? `export WARDEN_SERVICE_PREFIX=${quote(prefix)}\n` : ""].join("");
  writeFileSync(bin, `#!/bin/sh\n# Warden MCP command\n${pins}exec ${quote(node)} ${quote(join(repo, "dist", "cli.js"))} "$@"\n`, { mode: 0o755 });
  chmodSync(bin, 0o755);
  console.log(`Installed ${bin}`);
  if (!(process.env.PATH ?? "").split(":").includes(dirname(bin))) console.log(`Add ${dirname(bin)} to PATH: export PATH=${quote(dirname(bin))}:"$PATH"`);
}

function installClientRules() {
  const block = "<!-- warden:start -->\n" + readFileSync(join(repo, "examples", "client-instructions.txt"), "utf8").trim() + "\n<!-- warden:end -->";
  const codex = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const override = join(codex, "AGENTS.override.md");
  const paths = [join(homedir(), ".claude", "CLAUDE.md"), existsSync(override) && readFileSync(override, "utf8").trim() ? override : join(codex, "AGENTS.md")];
  for (const path of paths) {
    mkdirSync(dirname(path), { recursive: true });
    const old = existsSync(path) ? readFileSync(path, "utf8") : "";
    const next = old.includes("<!-- warden:start -->") ? old.replace(/<!-- warden:start -->[\s\S]*?<!-- warden:end -->/, block) : old.trimEnd() + "\n\n" + block + "\n";
    privateWrite(path, next);
    console.log(`Added Warden source priority to ${path}`);
  }
}

async function installService(label, args, keepAlive, interval) {
  const { installLaunchdService } = await import("../dist/setup/services.js");
  await installLaunchdService({ label, args, keepAlive, interval, home, prefix, cwd: repo });
}

let built = false;
/** A checkout builds dist/ first. A package install ships dist/ and skips this. */
function build() {
  if (built || packaged) return;
  if (!values["no-install"]) run("npm", ["ci"]);
  run("npm", ["run", "build"]);
  built = true;
}

/** Import a compiled module. In a checkout without dist/ yet, build first. */
async function importBuilt(path) {
  if (!existsSync(fileURLToPath(new URL(path, import.meta.url)))) build();
  return import(path);
}

async function main() {
  if (values.help) {
    console.log("Usage: npm run setup -- [--name NAME] [--agent ID] [--api-key-file FILE] [--funnel-port 10000]\n  --owner-approval   Require approval through the local owner command\n  --client-rules     Add source priority to local Claude Code and Codex instructions\n  --no-install       Skip npm ci; build still runs\n  --no-service       Do not install launchd services\n  --no-prompt        Require flags or existing config\n  --replace-command Preserve an existing warden command as warden-map\n  --bin-dir DIR      Choose the command directory\n  --port PORT        MCP port for a new config (default 7410)\n  --interactive      Step through setup (the default in a terminal without other flags)\n  --no-interactive   Use the scripted setup\n  --skip STEP        Skip an interactive step: node, home, services, connect, agent, dashboard (or 1 to 6)\n  --defaults         Take the default answer for every interactive question\nRuntime home: WARDEN_HOME or ~/.config/warden. Service labels: WARDEN_SERVICE_PREFIX or dev.warden. Existing values and tokens remain unchanged.");
    return;
  }
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Use Node.js 24 or later.");
  const { setupMode, parseSkip } = await importBuilt("../dist/setup/plan.js");
  if (setupMode({ flags: values, stdinTty: Boolean(process.stdin.isTTY), stdoutTty: Boolean(process.stdout.isTTY) }) === "interactive") {
    const skip = parseSkip(values.skip ?? []);
    build();
    process.env.WARDEN_HOME = home;
    const { runInteractiveSetup } = await import("../dist/setup/interactive.js");
    node = (await import("../dist/node-path.js")).stableNodePath();
    process.exitCode = await runInteractiveSetup({ repo, home, packaged, skip, defaults: Boolean(values.defaults),
      ...(!packaged || values["bin-dir"] ? { installCommand } : {}),
      name: values.name, agent: values.agent, apiKeyFile: values["api-key-file"] && resolve(values["api-key-file"]), port: values.port });
    return;
  }
  if (process.platform !== "darwin" && !values["no-service"]) throw new Error("launchd requires macOS. Use --no-service on another system.");
  build();
  process.env.WARDEN_HOME = home;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const { runCli } = await import("../dist/cli.js");
  // a stable Homebrew path (opt/node) survives brew upgrade. A versioned Cellar path does not.
  node = (await import("../dist/node-path.js")).stableNodePath();
  const { loadConfig, loadEnv, dbPath, serviceLabel } = await import("../dist/config.js");
  if (!existsSync(join(home, "config.yaml"))) {
    const name = values.name ?? await prompt("Owner name: ");
    if (await runCli(["init", "--name", name, ...(values.port ? ["--port", values.port] : [])]) !== 0) throw new Error("Warden init failed.");
  }
  loadEnv(home);
  if (!process.env.OPENROUTER_API_KEY) {
    const key = values["api-key-file"] ? readFileSync(resolve(values["api-key-file"]), "utf8").trim() : await prompt("OpenRouter API key (hidden): ", true);
    if (!key || /[\r\n]/.test(key)) throw new Error("The API key must be one non-empty line.");
    const existing = existsSync(join(home, ".env")) ? readFileSync(join(home, ".env"), "utf8") : "";
    privateWrite(join(home, ".env"), existing + `\nOPENROUTER_API_KEY=${JSON.stringify(key)}\n`);
  } else {
    const existing = existsSync(join(home, ".env")) ? readFileSync(join(home, ".env"), "utf8") : "";
    if (!parseEnv(existing).OPENROUTER_API_KEY) {
      const rest = existing.split("\n").filter(line => !/^\s*(export\s+)?OPENROUTER_API_KEY\s*=/.test(line)).join("\n");
      privateWrite(join(home, ".env"), rest + `\nOPENROUTER_API_KEY=${JSON.stringify(process.env.OPENROUTER_API_KEY)}\n`);
    }
  }
  chmodSync(join(home, ".env"), 0o600);
  // an npm install puts warden in the npm bin folder. Write the command file only when asked.
  if (!packaged || values["bin-dir"] || values["replace-command"]) installCommand();
  if (values["client-rules"]) installClientRules();
  // keep the memory HMAC key out of Time Machine. A key that does not exist yet gets it on creation.
  const { protectMemoryKey, memoryHmacKeyPath } = await import("../dist/memory/hmac-key.js");
  if (protectMemoryKey(memoryHmacKeyPath(home))) console.log(`Excluded ${memoryHmacKeyPath(home)} from Time Machine.`);
  const { openDb } = await import("../dist/db.js");
  const { AgentStore } = await import("../dist/agents.js");
  const config = loadConfig();
  const db = openDb(dbPath(config));
  let funnel;
  try {
    const agents = new AgentStore(db);
    const { privateWrite: savePrivate, tokenPath } = await import("../dist/token-files.js");
    const id = values.agent ?? "claude-code";
    if (!agents.get(id)) {
      db.transaction(() => {
        const path = tokenPath(id);
        if (existsSync(path)) throw new Error("A saved token file already exists for this ID.");
        const created = agents.add(id, { approvalMode: values["owner-approval"] ? "owner" : "client" });
        savePrivate(path, created.token + "\n");
        console.log(`Agent token saved to ${path}`);
      }).immediate();
    }
    if (values["owner-approval"]) agents.setApprovalMode(id, "owner");
    const path = join(home, "funnel.json");
    if (values["funnel-port"] || existsSync(path)) {
      const { funnelPublicPort, mergeFunnelFile, readFunnelFile, saveFunnelFile } = await import("../dist/funnel-setup.js");
      const old = readFunnelFile(path);
      const port = funnelPublicPort(old, values["funnel-port"]);
      const status = JSON.parse(execFileSync("tailscale", ["status", "--json"], { encoding: "utf8" }));
      if (status.BackendState !== "Running") throw new Error("Start Tailscale before setup.");
      const dns = status.Self.DNSName.replace(/\.$/, "");
      // keep every key that setup does not own, such as legacyToken: false.
      funnel = mergeFunnelFile(old, { port, dns, upstreamPort: config.port });
      const upstreamAgent = funnel.upstreamAgent;
      const publicToken = join(home, "funnel-token");
      if (!existsSync(publicToken)) privateWrite(publicToken, execFileSync("openssl", ["rand", "-hex", "32"], { encoding: "utf8" }));
      const backendToken = join(home, "funnel-upstream-token");
      if (!agents.get(upstreamAgent)) privateWrite(backendToken, agents.add(upstreamAgent).token + "\n");
      if (!existsSync(backendToken) || agents.verify(readFileSync(backendToken, "utf8").trim())?.id !== upstreamAgent) throw new Error("The saved upstream token does not match the Funnel agent.");
      saveFunnelFile(path, funnel);
    }
  } finally { db.close(); }
  if (!values["no-service"]) {
    // launchd starts the reader independently from the Node.js server.
    const { readerPath, whatsappDbPath, whatsappSocketPath } = await import("../dist/config.js");
    const reader = readerPath();
    if (existsSync(reader)) {
      await installService(serviceLabel("whatsapp"), [reader, "--db", whatsappDbPath(config), "--socket", whatsappSocketPath(config)], true);
      console.log(`WhatsApp reader service installed. Give Full Disk Access to ${reader}, then run warden whatsapp check.`);
    } else {
      console.log("The WhatsApp reader is not built. Run npm run build:reader, then npm run setup again.");
    }
    await installService(serviceLabel("server"), [node, join(repo, "dist", "cli.js"), "serve"], true);
    // web.service: true in config.yaml runs the owner web app as a service. The web: keys give its addresses and port.
    if (config.web.service) await installService(serviceLabel("web"), [node, join(repo, "dist", "cli.js"), "web"], true);
    if (funnel) {
      await installService(serviceLabel("proxy"), [node, join(repo, "dist", "funnel-proxy.js")], true);
      await installService(serviceLabel("funnel"), [node, join(repo, "scripts", "ensure-funnel.mjs")], false, 60);
    }
    console.log("launchd starts Warden at login and restarts it after a failure.");
  }
  if (funnel) console.log(`Public endpoint: ${funnel.publicOrigin}/mcp (alias /warden)\nEach client can use its own Warden token at this endpoint.\nShared token file: ${join(home, "funnel-token")}\nRun warden status to check Funnel activation.`);
  console.log("Setup complete. Use warden --help. Reconnect MCP clients after a server restart.");
}

main().catch(error => { console.error(`Setup stopped: ${error.message}`); process.exitCode = 1; });
