#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

// Bootstrap only: find dist/ before it exists. Every other path comes from dist/setup/paths.js.
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: {
  help: { type: "boolean" }, name: { type: "string" }, agent: { type: "string" },
  alias: { type: "string", multiple: true }, "no-tailscale": { type: "boolean" }, home: { type: "string" },
  "api-key-file": { type: "string" }, "funnel-port": { type: "string" },
  "no-install": { type: "boolean" }, "no-service": { type: "boolean" },
  "no-prompt": { type: "boolean" }, "replace-command": { type: "boolean" },
  "owner-approval": { type: "boolean" },
  "bin-dir": { type: "string" }, "client-rules": { type: "boolean" }, port: { type: "string" },
  interactive: { type: "boolean" }, "no-interactive": { type: "boolean" }, "non-interactive": { type: "boolean" }, verbose: { type: "boolean" }, skip: { type: "string", multiple: true },
  defaults: { type: "boolean" },
  "use-shell-key": { type: "boolean" }, "api-key-from-env": { type: "boolean" }, connect: { type: "string", multiple: true }, "google-address": { type: "string" },
  linger: { type: "boolean" }, "no-linger": { type: "boolean" }, dashboard: { type: "boolean" }, "no-dashboard": { type: "boolean" },
  "after-install": { type: "boolean" }, "no-path-edit": { type: "boolean" },
} });
// --non-interactive is another spelling of --no-interactive.
if (values["non-interactive"]) values["no-interactive"] = true;
// an npm install ships dist/ and no src/. It needs no npm ci and no build. (Bootstrap: this runs before dist/ exists.)
const packaged = existsSync(join(repo, "dist", "cli.js")) && !existsSync(join(repo, "src"));
/** Set in main() from dist/setup/paths.js: the data folder (--home, WARDEN_HOME or the default) and the path module. */
let home;
let paths;
const prefix = process.env.WARDEN_SERVICE_PREFIX?.trim() || "";
let node = process.execPath;
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const privateWrite = (path, content) => { writeFileSync(path, content, { mode: 0o600 }); chmodSync(path, 0o600); };
/** Run a build command. Its output shows only with --verbose, or when it fails. */
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: repo, env: process.env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
    stdio: values.verbose ? "inherit" : ["ignore", "pipe", "pipe"] });
  if (result.status === 0) return;
  if (!values.verbose) process.stderr.write(`${result.stdout ?? ""}${result.stderr ?? ""}`);
  throw new Error(`${command} ${args.join(" ")} failed.${result.error ? ` ${result.error.message}` : ""}`);
};

async function prompt(question, secret = false) {
  if (values["no-prompt"] || !process.stdin.isTTY) throw new Error("Supply --name or --api-key-file, or run setup in a terminal.");
  process.stdout.write(question);
  const rl = createInterface({ input: process.stdin, terminal: false });
  if (secret) execFileSync("stty", ["-echo"], { stdio: "inherit" });
  try { return (await rl.question("")).trim(); }
  finally { if (secret) { execFileSync("stty", ["echo"], { stdio: "inherit" }); process.stdout.write("\n"); } rl.close(); }
}

/** Write the warden command file. It pins a data folder that is not the default, so the command finds this install. */
function installCommand(dataHome = home, say = console.log) {
  const bin = paths.commandFile(values["bin-dir"]);
  const cli = paths.cli();
  mkdirSync(dirname(bin), { recursive: true });
  if (existsSync(bin)) {
    const own = !lstatSync(bin).isSymbolicLink() && readFileSync(bin, "utf8").includes("# Warden MCP command");
    // a second install must not take over the command of another checkout or another WARDEN_HOME.
    if (own && !values["replace-command"] && !readFileSync(bin, "utf8").includes(quote(cli))) {
      throw new Error(`${bin} runs another Warden checkout. Use --bin-dir for a second install, or --replace-command to point it here.`);
    }
    const linked = lstatSync(bin).isSymbolicLink() && realpathSync(bin) === cli;
    if (!own && !linked) {
      if (!values["replace-command"]) throw new Error("Another command owns ~/.local/bin/warden. Use --replace-command to preserve it as warden-map.");
      if (existsSync(bin + "-map")) throw new Error("warden-map already exists. Resolve the command conflict first.");
      renameSync(bin, bin + "-map");
      say("Preserved the previous command as warden-map.");
    } else if (linked) renameSync(bin, bin + ".previous-link");
  }
  // pin a custom WARDEN_HOME and service prefix, so the command never falls back to the default install.
  const pins = [dataHome !== paths.defaultHome() ? `export WARDEN_HOME=${quote(dataHome)}\n` : "", prefix ? `export WARDEN_SERVICE_PREFIX=${quote(prefix)}\n` : ""].join("");
  writeFileSync(bin, `#!/bin/sh\n# Warden MCP command\n${pins}exec ${quote(node)} ${quote(cli)} "$@"\n`, { mode: 0o755 });
  chmodSync(bin, 0o755);
  say(`Installed ${bin}`);
  if (!(process.env.PATH ?? "").split(":").includes(dirname(bin))) say(`Add ${dirname(bin)} to PATH: export PATH=${quote(dirname(bin))}:"$PATH"`);
}

function installClientRules() {
  const block = "<!-- warden:start -->\n" + readFileSync(paths.example("client-instructions.txt"), "utf8").trim() + "\n<!-- warden:end -->";
  const codex = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const override = join(codex, "AGENTS.override.md");
  const files = [join(homedir(), ".claude", "CLAUDE.md"), existsSync(override) && readFileSync(override, "utf8").trim() ? override : join(codex, "AGENTS.md")];
  for (const path of files) {
    mkdirSync(dirname(path), { recursive: true });
    const old = existsSync(path) ? readFileSync(path, "utf8") : "";
    const next = old.includes("<!-- warden:start -->") ? old.replace(/<!-- warden:start -->[\s\S]*?<!-- warden:end -->/, block) : old.trimEnd() + "\n\n" + block + "\n";
    privateWrite(path, next);
    console.log(`Added Warden source priority to ${path}`);
  }
}

async function installService(label, args, keepAlive, interval) {
  const { installLaunchdService } = await import("../dist/setup/services.js");
  await installLaunchdService({ label, args, keepAlive, interval, home, prefix, cwd: paths.packageRoot() });
}

/** A checkout builds dist/ once, before setup reads any compiled module. A package install ships dist/ and skips this. */
function build() {
  if (packaged) return;
  console.log("Building Warden from this checkout. The first time takes a minute or two.");
  if (!values["no-install"]) run("npm", ["ci"]);
  run("npm", ["run", "build"]);
}

async function main() {
  if (values.help) {
    console.log(`Usage: warden setup [flags] (in a checkout: npm run setup -- [flags])

In a terminal, setup shows its defaults and asks you to confirm them. Then it asks for the OpenRouter API
key (hidden, press Enter to add it later), connects the sources that you pick, and gives each agent that you
pick a token and its config to copy. Press Ctrl-C to stop. Without a terminal, or with --defaults, it asks
nothing about sources and agents. Run it again at any time. Existing config, tokens and data stay as they are.

Flags that answer the questions, or change a default:
  --home DIR           Data folder (default: WARDEN_HOME or ~/.config/warden)
  --name NAME          Owner name (default: the full name of your account, else the user name).
                       With an existing config, --interactive --name NAME changes the name.
  --api-key-file FILE  Read the OpenRouter API key from FILE
  --use-shell-key      Save OPENROUTER_API_KEY from the shell without the question
  --api-key-from-env   The same as --use-shell-key
  --agent ID           First agent (default claude-code)
  --connect LIST       Connect these sources: google, granola, notion, superlist, whatsapp (macOS). Setup
                       then does not ask which ones. Separate them with commas. Repeat for more.
  --google-address A   The Google address for --connect google
  --linger, --no-linger  Linux: keep Warden running after you log out, or not (default: on). Linger
                       tries loginctl, then sudo. sudo may ask for your password
  --no-path-edit       Do not add the warden folder to PATH in your shell profile. Print the line.
  --dashboard          Run the dashboard as a service, also in an existing config (new configs do by default)
  --no-dashboard       A new config without the dashboard service
  --skip STEP          Skip a part: home, services, agent, connect, dashboard (repeat, or use commas)
  --defaults           Take the default answer for every question and read nothing. On a terminal, the output keeps
                       its colors. With --connect, a sign-in opens the browser and waits for at most 5 minutes
  --interactive        Use the interactive setup, also without a terminal
  --no-interactive     Use the scripted setup, also with other flags (--non-interactive is the same). It connects no
                       source. In a terminal, it asks for a missing owner name and API key; see --no-prompt
  --verbose            Show the output of builds and sign-ins. Without it, a build shows output only when it fails
  --after-install      Used by install.sh: skip the overview and steps 1 and 2
  --name, --agent and --api-key-file alone select the scripted setup, as before. Add --interactive to use
  them with the interactive setup. install.sh does this for you.

Scripted setup (any of these selects it, as before):
  --name NAME        Owner name for a new config
  --alias ALIAS      Another name of the owner (repeat for more)
  --no-tailscale     Bind 127.0.0.1 only in a new config
  --agent ID         First agent (default claude-code)
  --api-key-file FILE  Read the OpenRouter API key from FILE
  --funnel-port PORT Public Funnel port (default 10000)
  --owner-approval   Turn chat approval off for the agent. Requests always show in the owner queue,
                     and a client that supports forms also shows a form
  --client-rules     Add source priority to local Claude Code and Codex instructions
  --no-install       Skip npm ci; build still runs
  --no-service       Do not install background services, also with the flags above
  --no-prompt        Require flags or existing config
  --replace-command  Preserve an existing warden command as warden-map
  --bin-dir DIR      Choose the command directory
  --port PORT        MCP port for a new config (default 7410)

Runtime home: WARDEN_HOME or ~/.config/warden. Service labels: WARDEN_SERVICE_PREFIX or dev.warden.
The services bind 127.0.0.1, and the Tailscale address when Tailscale runs. Setup never prints a token.`);
    return;
  }
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Use Node.js 24 or later.");
  // Build first, also when dist/ exists: after an upgrade in a checkout, dist/ holds the old flag rules.
  build();
  const { setupMode, skippedSteps, scriptedNote, skipNumberNote, resolveHomeInput, judgeHome, maskKey } = await import("../dist/setup/plan.js");
  ({ paths } = await import("../dist/setup/paths.js"));
  home = values.home === undefined ? paths.home() : resolveHomeInput(values.home, { cwd: process.cwd(), userHome: homedir(), fallback: paths.home() });
  const mode = setupMode({ flags: values, stdinTty: Boolean(process.stdin.isTTY), stdoutTty: Boolean(process.stdout.isTTY) });
  // --no-service and --skip count in both setups.
  const skip = skippedSteps(values);
  const skipNote = skipNumberNote(values.skip ?? []);
  if (skipNote) console.error(skipNote);
  const { agentIdProblem } = await import("../dist/setup/agent-config.js");
  const reserved = values.agent === undefined ? undefined : agentIdProblem(values.agent);
  if (reserved) throw new Error(reserved);
  if (mode === "interactive") {
    process.env.WARDEN_HOME = home;
    const { runInteractiveSetup } = await import("../dist/setup/interactive.js");
    node = (await import("../dist/node-path.js")).stableNodePath();
    process.exitCode = await runInteractiveSetup({ repo, home, homeFromFlag: values.home !== undefined, packaged, skip, defaults: Boolean(values.defaults), verbose: Boolean(values.verbose),
      ...(!packaged || values["bin-dir"] ? { installCommand } : {}),
      name: values.name, aliases: values.alias, noTailscale: values["no-tailscale"], agent: values.agent, ownerApproval: Boolean(values["owner-approval"]), apiKeyFile: values["api-key-file"] && resolve(values["api-key-file"]), port: values.port,
      useShellKey: Boolean(values["use-shell-key"] || values["api-key-from-env"]), googleAddress: values["google-address"], afterInstall: Boolean(values["after-install"]), noPathEdit: Boolean(values["no-path-edit"]),
      ...(values.connect ? { connect: values.connect.flatMap(v => v.split(",")).map(v => v.trim()).filter(Boolean) } : {}),
      ...(values.linger || values["no-linger"] ? { linger: Boolean(values.linger) && !values["no-linger"] } : {}),
      ...(values.dashboard || values["no-dashboard"] ? { dashboard: Boolean(values.dashboard) && !values["no-dashboard"] } : {}),
      profileLines: (process.env.WARDEN_INSTALL_PROFILE ?? "").split("\n").filter(Boolean) });
    return;
  }
  const ignored = scriptedNote(values);
  if (ignored) console.error(ignored);
  // --defaults reads nothing, also in the scripted setup.
  if (values.defaults) values["no-prompt"] = true;
  if (process.platform !== "darwin" && !skip.has("services")) throw new Error("launchd requires macOS. Use --no-service on another system.");
  if (values.home !== undefined) {
    // --home in the scripted setup: the same checks as step 2, without questions. A folder with other files is used with a warning.
    const { probeHome } = await import("../dist/setup/home.js");
    const verdict = judgeHome(probeHome(home));
    if (verdict.kind === "error") throw new Error(verdict.message);
    if (verdict.kind === "confirm") console.log(`Warning: ${verdict.message} Warden adds its files beside them.`);
  }
  process.env.WARDEN_HOME = home;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const { initHome } = await import("../dist/setup/init.js");
  // a stable Homebrew path (opt/node) survives brew upgrade. A versioned Cellar path does not.
  node = (await import("../dist/node-path.js")).stableNodePath();
  const { loadConfig, loadEnv } = await import("../dist/config.js");
  if (!existsSync(paths.config(home))) {
    const name = values.name ?? await prompt("Owner name: ");
    // a new config runs the dashboard as a service, as in the interactive setup. --no-dashboard keeps it off.
    initHome({ name, aliases: values.alias, noTailscale: values["no-tailscale"], port: values.port, webService: !values["no-dashboard"] }, { out: console.log, err: console.error });
  }
  const shellKey = process.env.OPENROUTER_API_KEY?.trim();
  const saveKey = (key) => {
    const existing = existsSync(paths.env(home)) ? readFileSync(paths.env(home), "utf8") : "";
    const rest = existing.split("\n").filter(line => !/^\s*(export\s+)?OPENROUTER_API_KEY\s*=/.test(line)).join("\n");
    privateWrite(paths.env(home), rest + `\nOPENROUTER_API_KEY=${JSON.stringify(key)}\n`);
  };
  const existingEnv = existsSync(paths.env(home)) ? readFileSync(paths.env(home), "utf8") : "";
  const savedKey = Boolean(parseEnv(existingEnv).OPENROUTER_API_KEY);
  // A shell OPENROUTER_API_KEY is never saved silently. The scripted setup needs --api-key-from-env (or --use-shell-key).
  const fromEnv = Boolean(values["use-shell-key"] || values["api-key-from-env"]);
  if (values["api-key-file"]) {
    const key = readFileSync(resolve(values["api-key-file"]), "utf8").trim();
    if (!key || /[\r\n]/.test(key)) throw new Error("The API key must be one non-empty line.");
    saveKey(key);
    console.log("Saved the OpenRouter API key from the file.");
  } else if (savedKey) {
    console.log("The OpenRouter API key is already saved.");
  } else if (shellKey && fromEnv) {
    if (/[\r\n]/.test(shellKey)) throw new Error("The API key must be one non-empty line.");
    saveKey(shellKey);
    console.log(`Saved OPENROUTER_API_KEY from the shell (${maskKey(shellKey)}).`);
  } else if (shellKey) {
    console.log(`Your shell has an OpenRouter API key (${maskKey(shellKey)}). It was not saved. To save it, run setup again with --api-key-from-env, or give --api-key-file FILE.`);
  } else {
    const key = await prompt("OpenRouter API key (hidden): ", true);
    if (!key || /[\r\n]/.test(key)) throw new Error("The API key must be one non-empty line.");
    saveKey(key);
    console.log("Saved the OpenRouter API key.");
  }
  if (existsSync(paths.env(home))) chmodSync(paths.env(home), 0o600);
  // an npm install puts warden in the npm bin folder. Write the command file only when asked.
  if (!packaged || values["bin-dir"] || values["replace-command"]) installCommand();
  if (values["client-rules"]) installClientRules();
  const { openDb } = await import("../dist/db.js");
  const { AgentStore } = await import("../dist/agents.js");
  const config = loadConfig();
  const db = openDb(paths.db(config));
  let funnel;
  try {
    // The same option as the self-hosted server: a change of the approval mode then keeps the native flag of an old agent.
    const agents = new AgentStore(db, { chatByDefault: true });
    const { privateWrite: savePrivate } = await import("../dist/token-files.js");
    const id = values.agent ?? "claude-code";
    if (!skip.has("agent") && !agents.get(id)) {
      db.transaction(() => {
        const path = paths.agentToken(id);
        if (existsSync(path)) throw new Error("A saved token file already exists for this ID.");
        const created = agents.add(id, { approvalMode: values["owner-approval"] ? "owner" : "client" });
        savePrivate(path, created.token + "\n");
        console.log(`Agent token saved to ${path}`);
      }).immediate();
    }
    if (values["owner-approval"] && !skip.has("agent")) agents.setApprovalMode(id, "owner");
    const path = paths.funnelFile(home);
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
      const publicToken = paths.funnelToken(home);
      if (!existsSync(publicToken)) privateWrite(publicToken, execFileSync("openssl", ["rand", "-hex", "32"], { encoding: "utf8" }));
      const backendToken = paths.funnelUpstreamToken(home);
      if (!agents.get(upstreamAgent)) privateWrite(backendToken, agents.add(upstreamAgent).token + "\n");
      if (!existsSync(backendToken) || agents.verify(readFileSync(backendToken, "utf8").trim())?.id !== upstreamAgent) throw new Error("The saved upstream token does not match the Funnel agent.");
      saveFunnelFile(path, funnel);
    }
  } finally { db.close(); }
  if (!skip.has("services")) {
    // launchd starts the reader independently from the Node.js server.
    const reader = paths.reader();
    if (existsSync(reader)) {
      await installService(paths.serviceLabel("whatsapp"), [reader, "--db", paths.whatsappDb(config), "--socket", paths.whatsappSocket(config)], true);
      console.log(`WhatsApp reader service installed. Give Full Disk Access to ${reader}, then run warden whatsapp check.`);
    } else {
      console.log("The WhatsApp reader is not built. Run npm run build:reader, then npm run setup again.");
    }
    await installService(paths.serviceLabel("server"), [node, paths.cli(), "service", "serve"], true);
    // web.service: true in config.yaml runs the owner web app as a service. The web: keys give its addresses and port.
    if (config.web.service && !skip.has("dashboard")) await installService(paths.serviceLabel("web"), [node, paths.cli(), "web", "serve"], true);
    if (funnel) {
      await installService(paths.serviceLabel("proxy"), [node, paths.funnelProxy()], true);
      await installService(paths.serviceLabel("funnel"), [node, paths.script("ensure-funnel.mjs")], false, 60);
    }
    console.log("launchd starts Warden at login and restarts it after a failure.");
  }
  if (funnel) console.log(`Public endpoint: ${funnel.publicOrigin}/mcp (alias /warden)\nEach client can use its own Warden token at this endpoint.\nShared token file: ${paths.funnelToken(home)}\nRun warden service status to check Funnel activation.`);
  console.log("Setup complete. Use warden --help. Reconnect MCP clients after a server restart.");
}

main().catch(error => { console.error(`Setup stopped: ${error.message}`); process.exitCode = 1; });
