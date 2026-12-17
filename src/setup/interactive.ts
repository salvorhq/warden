import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { parseEnv } from "node:util";
import { parseDocument } from "yaml";
import { AgentStore } from "../agents.js";
import { buildCatalog } from "../catalog.js";
import { runCli } from "../cli.js";
import { loadConfig, loadEnv, type Config } from "../config.js";
import { openDb } from "../db.js";
import { protectMemoryKey } from "../memory/hmac-key.js";
import { stableNodePath } from "../node-path.js";
import { privateWrite } from "../token-files.js";
import { probeHome } from "./home.js";
import { initHome } from "./init.js";
import { paths } from "./paths.js";
import { detectOs, gecosName, googleAccountId, judgeHome, keyPlan, LINUX_NOTE, ownerNameDefault, parseSourcePicks, parseYesNo, profileLineFor, profileTarget, progress,
  questionsHeader, resolveHomeInput, serviceAction, shellExportLine, sourceList, type OsInfo, type ServiceAction, type Source, type StepId } from "./plan.js";
import { enableLinger, installLaunchdService, installSystemdService, launchdLoaded, launchdOwnership, launchdRunning, lingerEnabled, systemdActive, systemdOwnership,
  type ServiceSpec } from "./services.js";

export interface InteractiveOptions {
  /** The package or checkout folder that holds dist/ and scripts/. */
  repo: string;
  /** The Warden runtime home (WARDEN_HOME). When it cannot be used, setup asks for another folder. */
  home: string;
  /** True when --home gave the folder. Setup then checks it and asks nothing about it. */
  homeFromFlag?: boolean;
  /** True for an npm install: no checkout, no build step. */
  packaged: boolean;
  skip: Set<StepId>;
  /** Take the default answer for every question and read nothing. */
  defaults: boolean;
  name?: string;
  aliases?: string[];
  noTailscale?: boolean;
  agent?: string;
  apiKeyFile?: string;
  port?: string;
  /** --use-shell-key: save OPENROUTER_API_KEY from the shell without the question. */
  useShellKey?: boolean;
  /** --connect: the sources to connect at the end, without the question. An empty list connects none. */
  connect?: string[];
  /** --google-address: the Google address for "google" in --connect. */
  googleAddress?: string;
  /** --linger or --no-linger (Linux). Unset: the same as --linger. Linger tries loginctl, then sudo. */
  linger?: boolean;
  /** --dashboard: run the dashboard as a service, also in an existing config. --no-dashboard: a new config without it. */
  dashboard?: boolean;
  /** install.sh showed the overview and ran steps 1 and 2. */
  afterInstall?: boolean;
  /** --no-path-edit: print the PATH lines for the shell profile, and do not add them. */
  noPathEdit?: boolean;
  /** Lines for the shell profile from install.sh, such as a PATH line. The summary shows them. */
  profileLines?: string[];
  /** A checkout has no npm bin folder, so setup also writes the warden command, which pins this data folder. Unset for an npm install. */
  installCommand?: (home: string) => void;
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  out?: (line: string) => void;
  /** System facts. Tests replace them. */
  system?: { fullName?: () => string | null; username?: string };
}

/**
 * Reads one answer per question. An async iterator keeps lines that arrive early, so answers piped on stdin
 * all reach their question. At the end of input every question takes its default.
 */
class Answers {
  private lines?: AsyncIterator<string>;
  private rl?: ReturnType<typeof createInterface>;
  private ended = false;
  /** True when no more answers can come: --defaults, or the end of the input. */
  get finished(): boolean { return this.defaults || this.ended; }
  constructor(private readonly input: NodeJS.ReadableStream & { isTTY?: boolean }, private readonly defaults: boolean, private readonly out: (s: string) => void) {}

  async ask(question: string, fallback = "", secret = false): Promise<string> {
    if (this.defaults || this.ended) {
      this.out(`${question}${fallback && !secret ? fallback : ""}`);
      return fallback;
    }
    // turn off the echo before the question shows, so a fast answer is never echoed.
    const hide = secret && this.input.isTTY;
    if (hide) execFileSync("stty", ["-echo"], { stdio: "inherit" });
    process.stdout.write(question);
    this.rl ??= createInterface({ input: this.input, terminal: false });
    this.lines ??= this.rl[Symbol.asyncIterator]();
    try {
      const next = await this.lines.next();
      if (next.done) { this.ended = true; process.stdout.write("\n"); return fallback; }
      if (!this.input.isTTY && !secret) process.stdout.write(next.value + "\n");
      if (!this.input.isTTY && secret) process.stdout.write("\n");
      return next.value.trim() || fallback;
    } finally {
      if (hide) { execFileSync("stty", ["echo"], { stdio: "inherit" }); process.stdout.write("\n"); }
    }
  }

  /** Stop reading. An open reader on stdin keeps the process alive after setup ends. */
  close(): void {
    this.rl?.close();
    if (this.input === process.stdin) process.stdin.pause();
  }

  async yesNo(question: string, fallback: boolean): Promise<boolean> {
    for (;;) {
      const parsed = parseYesNo(await this.ask(`${question} [${fallback ? "Y/n" : "y/N"}] `, ""), fallback);
      if (parsed !== null) return parsed;
      this.out("  Please answer y or n.");
    }
  }
}

function hasCommand(command: string, args = ["--version"]): boolean {
  const result = spawnSync(command, args, { stdio: "ignore" });
  return !result.error && result.status === 0;
}

function configOrNull(home: string): Config | null {
  return existsSync(paths.config(home)) ? loadConfig(paths.config(home)) : null;
}

function envHasKey(home: string): boolean {
  const path = paths.env(home);
  return existsSync(path) && Boolean(parseEnv(readFileSync(path, "utf8")).OPENROUTER_API_KEY);
}

/** Add OPENROUTER_API_KEY to .env, the same way the scripted setup does. Other lines stay. */
function saveApiKey(home: string, key: string): void {
  if (!key || /[\r\n]/.test(key)) throw new Error("The API key must be one non-empty line.");
  const path = paths.env(home);
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const rest = existing.split("\n").filter((line) => !/^\s*(export\s+)?OPENROUTER_API_KEY\s*=/.test(line)).join("\n");
  privateWrite(path, rest + `\nOPENROUTER_API_KEY=${JSON.stringify(key)}\n`);
  chmodSync(path, 0o600);
}

/** Turn on web.service in an existing config.yaml. Comments and the other keys stay. */
function enableWebService(home: string): void {
  const path = paths.config(home);
  const doc = parseDocument(readFileSync(path, "utf8"));
  doc.setIn(["web", "service"], true);
  writeFileSync(path, doc.toString(), { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * --name for an existing config: change subject.name in config.yaml. Comments and the other keys stay. The vault
 * descriptions that still hold the old name (the seed text) get the new name. Descriptions changed by hand stay.
 */
function renameOwner(home: string, config: Config, name: string): void {
  const path = paths.config(home);
  const doc = parseDocument(readFileSync(path, "utf8"));
  doc.setIn(["subject", "name"], name);
  writeFileSync(path, doc.toString(), { mode: 0o600 });
  chmodSync(path, 0o600);
  if (!existsSync(paths.db(config))) return;
  const db = openDb(paths.db(config));
  try {
    const before = new Map(buildCatalog(config.subject.name).map((r) => [r.key, r.description]));
    const update = db.prepare("UPDATE resources SET description = ? WHERE key = ? AND description = ?");
    db.transaction(() => {
      for (const r of buildCatalog(name)) update.run(r.description, r.key, before.get(r.key));
    })();
  } finally { db.close(); }
}

/** The full name of the account: "id -F" on macOS, the gecos field on Linux. null when there is none. */
function systemFullName(username: string): string | null {
  try {
    if (process.platform === "darwin") return execFileSync("id", ["-F"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
    if (process.platform === "linux") {
      const got = spawnSync("getent", ["passwd", username], { encoding: "utf8" });
      const line = got.status === 0 ? got.stdout.trim() : readFileSync("/etc/passwd", "utf8").split("\n").find((l) => l.startsWith(`${username}:`)) ?? "";
      return gecosName(line) || null;
    }
  } catch { /* no full name: the user name is the default */ }
  return null;
}

/** "~/.config/warden" for a path in the home folder. */
function tilde(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

function packageVersion(): string {
  try { return (JSON.parse(readFileSync(`${paths.packageRoot()}/package.json`, "utf8")) as { version?: string }).version ?? ""; } catch { return ""; }
}

interface PlannedService { name: "server" | "web" | "whatsapp"; spec: ServiceSpec }

function plannedServices(opts: InteractiveOptions, os: OsInfo, config: Config): PlannedService[] {
  const node = stableNodePath();
  const cli = paths.cli();
  const base = { home: opts.home, prefix: process.env.WARDEN_SERVICE_PREFIX?.trim() || "", cwd: paths.packageRoot(), keepAlive: true };
  const out: PlannedService[] = [];
  const reader = paths.reader();
  if (os.kind === "macos" && existsSync(reader)) {
    out.push({ name: "whatsapp", spec: { ...base, label: paths.serviceLabel("whatsapp"), args: [reader, "--db", paths.whatsappDb(config), "--socket", paths.whatsappSocket(config)] } });
  }
  out.push({ name: "server", spec: { ...base, label: paths.serviceLabel("server"), args: [node, cli, "service", "serve"] } });
  if (config.web.service && !opts.skip.has("dashboard")) out.push({ name: "web", spec: { ...base, label: paths.serviceLabel("web"), args: [node, cli, "web", "serve"] } });
  return out;
}

function dashboardUrls(config: Config): string[] {
  const hosts = config.web.hosts ?? ["127.0.0.1", ...config.bind.filter((h) => h.startsWith("100."))];
  return [...new Set(hosts)].map((h) => `http://${h.includes(":") ? `[${h}]` : h}:${config.web.port}/`);
}

/** "Claude Code" for the default agent, or the agent ID. */
const agentName = (id: string) => id === "claude-code" ? "Claude Code" : `agent "${id}"`;

export async function runInteractiveSetup(opts: InteractiveOptions): Promise<number> {
  const out = opts.out ?? ((line: string) => console.log(line));
  const answers = new Answers(opts.input ?? process.stdin, opts.defaults, out);
  try { return await setupFlow(opts, answers, out); } finally { answers.close(); }
}

async function setupFlow(opts: InteractiveOptions, answers: Answers, out: (line: string) => void): Promise<number> {
  const os = detectOs(process.platform, process.platform === "linux" && existsSync("/etc/os-release") ? readFileSync("/etc/os-release", "utf8") : "");
  const io = { out, err: (s: string) => console.error(s), prompt: (q: string) => answers.ask(q) };
  /** initHome prints internal details (resources, next commands). Setup shows its own lines. */
  const quiet = { out: () => {}, err: () => {} };
  const username = opts.system?.username ?? userInfo().username;
  const machine = os.kind === "macos" ? "this Mac" : "this computer";
  const agentId = opts.agent ?? "claude-code";
  const notes = (lines: string[]) => { for (const line of lines) out(`      ${line}`); };
  let failed = false;
  const profile = [...(opts.profileLines ?? [])];

  if (!opts.afterInstall) {
    const existing = configOrNull(opts.home);
    out("Warden setup");
    out("");
    if (os.kind === "linux") { out(`Note: ${LINUX_NOTE}`); out(""); }
    out(`This sets up Warden on ${machine}:`);
    out(`  - Your data in ${tilde(opts.home)} (private to your user)`);
    if (!opts.skip.has("services") && os.kind !== "other") {
      const dashboard = !opts.skip.has("dashboard") && (existing ? existing.web.service || opts.dashboard === true : opts.dashboard !== false);
      out(`  - A background service${os.kind === "linux" ? " (systemd user service)" : ""} that keeps Warden running${dashboard ? ", and the dashboard" : ""}`);
    }
    if (!opts.skip.has("agent")) out(`  - An access token for ${agentName(agentId)}`);
    out("");
    out("Press Enter to accept the answer in [brackets]. Press Ctrl-C to stop at any time.");
    out('You can run "warden setup" again later. It keeps your data.');
    out("");
    out(`${progress(1, "Checking Node.js")} found ${process.version}`);
    const version = packageVersion();
    out(`${progress(2, "Checking Warden")} ${version ? `version ${version} ` : ""}is installed`);
  }

  // The data folder is not asked on the default path. Setup asks only when the folder cannot be used.
  if (!opts.skip.has("home") || opts.homeFromFlag) {
    const home = await pickHome(opts, answers, out);
    if (home === null) {
      out("Setup stopped. Choose another data folder and run warden setup again.");
      return 1;
    }
    opts.home = home;
    process.env.WARDEN_HOME = home;
    if (home !== paths.defaultHome()) profile.push(shellExportLine(home));
  }

  // The only question here is the API key. The owner name comes from --name or the account, and linger is on unless --no-linger.
  const config0 = configOrNull(opts.home);
  const key = opts.skip.has("home") ? { kind: "saved" as const }
    : keyPlan({ saved: envHasKey(opts.home), file: opts.apiKeyFile, shellKey: process.env.OPENROUTER_API_KEY });
  const askKey = key.kind === "ask" || (key.kind === "shell" && !opts.useShellKey);
  const name = opts.name ?? (config0 ? undefined : ownerNameDefault({ fullName: (opts.system?.fullName ?? (() => systemFullName(username)))(), username }));
  let newKey: string | undefined;
  const linger = os.kind === "linux" && !opts.skip.has("services") && opts.linger !== false;
  if (askKey) { out(""); out(questionsHeader(1)); }
  if (key.kind === "file") newKey = readFileSync(key.path, "utf8").trim();
  if (key.kind === "shell") {
    if (opts.useShellKey) newKey = process.env.OPENROUTER_API_KEY!.trim();
    else {
      out(`  Your shell has an OpenRouter API key: ${key.masked}`);
      const notSaved = "Not saved: give --use-shell-key to save it.";
      if (answers.finished) out(`  Use the key from your shell? ${notSaved}`);
      else {
        const yes = await answers.yesNo("  Use the key from your shell?", true);
        // An empty line (Enter) takes the shown default, yes. The end of input is no answer, so it never saves the key.
        if (answers.finished) out(`  No answer. ${notSaved}`);
        else if (yes) newKey = process.env.OPENROUTER_API_KEY!.trim();
        else newKey = await answers.ask("  OpenRouter API key (hidden, press Enter to add it later): ", "", true) || undefined;
      }
    }
  }
  if (key.kind === "ask") newKey = await answers.ask("  OpenRouter API key (hidden, press Enter to add it later): ", "", true) || undefined;
  out("");

  // [3/5] The data folder, the config, the database and the API key.
  let newConfig = false;
  {
    const line = progress(3, "Setting up your data folder");
    if (opts.skip.has("home")) out(`${line} skipped`);
    else {
      try {
        mkdirSync(opts.home, { recursive: true, mode: 0o700 });
        chmodSync(opts.home, 0o700);
        let changed = false;
        const extra: string[] = [];
        let config = configOrNull(opts.home);
        if (!config) {
          if (!name) throw new Error("Setup needs the owner name. Give --name NAME.");
          initHome({ name, aliases: opts.aliases, noTailscale: opts.noTailscale, port: opts.port, webService: opts.dashboard !== false }, quiet);
          config = configOrNull(opts.home)!;
          changed = newConfig = true;
          if (!config.bind.some((h) => h.startsWith("100."))) {
            extra.push(opts.noTailscale ? `Warden listens on ${machine} only (--no-tailscale).` : `Tailscale is not running, so only ${machine} can reach Warden.`);
          }
        } else {
          if (opts.name && opts.name !== config.subject.name) {
            renameOwner(opts.home, config, opts.name);
            extra.push(`The owner name is now ${opts.name}. A running server uses it after a restart.`);
            config = configOrNull(opts.home)!;
            changed = true;
          }
          if (!existsSync(paths.db(config))) {
            // initHome keeps an existing config and creates the database.
            initHome({ name: config.subject.name }, quiet);
            changed = true;
          }
        }
        if (opts.dashboard === true && !config.web.service) {
          enableWebService(opts.home);
          extra.push("The dashboard now runs as a service (web.service: true in config.yaml).");
          changed = true;
        }
        if (newKey && !envHasKey(opts.home)) { saveApiKey(opts.home, newKey); changed = true; }
        if (opts.installCommand) {
          try { opts.installCommand(opts.home); } catch (error) { extra.push((error as Error).message); }
        }
        // keep the memory HMAC key out of Time Machine. A key that does not exist yet gets it on creation.
        protectMemoryKey(paths.memoryKey(opts.home));
        out(`${line} ${changed ? "done" : "already done"}`);
        notes(extra);
      } catch (error) {
        out(`${line} failed`);
        notes([(error as Error).message]);
        failed = true;
      }
    }
  }

  const config = configOrNull(opts.home);
  const hasKey = envHasKey(opts.home);
  const serverLabel = paths.serviceLabel("server");
  const statusCommand = os.kind === "linux" ? `systemctl --user status ${serverLabel}` : "warden service status";
  let webRunning = false;
  let servicesInstalled = false;

  // [4/5] The background services. They install without a question. The server waits for the API key.
  {
    const word = (waiting: boolean) => waiting ? "Installing the background service" : "Starting the background service";
    const suffix = os.kind === "linux" ? " (systemd)" : "";
    if (opts.skip.has("services")) out(`${progress(4, word(false) + suffix)} skipped`);
    else if (os.kind === "other") { out(`${progress(4, word(false))} skipped`); notes([`Background services need macOS or Linux. This system is ${process.platform}.`]); }
    else if (!config) { out(`${progress(4, word(false) + suffix)} skipped`); notes(["The data folder is not set up yet."]); }
    else {
      const running = (label: string) => os.kind === "macos" ? launchdLoaded(label) : systemdActive(label);
      const owner = (label: string) => os.kind === "macos" ? launchdOwnership(label, opts.home) : systemdOwnership(label, opts.home);
      const extra: string[] = [];
      let changed = false;
      let waiting = false;
      let serverInstalled = false;
      let stepFailed = false;
      for (const { name: kind, spec } of plannedServices(opts, os, config)) {
        const own = owner(spec.label);
        const action: ServiceAction = serviceAction({ owner: own, running: own === "ours" && running(spec.label), needsKey: kind === "server", hasKey });
        if (kind === "server" && !hasKey && action !== "refuse") waiting = true;
        if (action === "refuse") { extra.push(`${spec.label} belongs to another Warden install. Not changed. Set WARDEN_SERVICE_PREFIX for a second install.`); stepFailed = true; continue; }
        if (action === "none") { if (kind === "web") webRunning = true; servicesInstalled = true; if (kind === "server") serverInstalled = true; continue; }
        try {
          const start = action === "install-and-start";
          if (os.kind === "macos") await installLaunchdService(spec, { start, quiet: true }); else installSystemdService(spec, { start, quiet: true });
          changed = servicesInstalled = true;
          if (kind === "server") serverInstalled = true;
          if (kind === "web" && start) webRunning = true;
          if (kind === "whatsapp") extra.push(`Give Full Disk Access to ${paths.reader()}, then run warden whatsapp check.`);
        } catch (error) { extra.push((error as Error).message); stepFailed = true; }
      }
      if (stepFailed) failed = true;
      // A dashboard that fails at start (for example, its port is in use) must not show as running. Give it a moment.
      const web = plannedServices(opts, os, config).find((p) => p.name === "web");
      if (web && webRunning) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        webRunning = os.kind === "macos" ? launchdRunning(web.spec.label) : systemdActive(web.spec.label);
        if (!webRunning) extra.push(`The dashboard did not start. See the log in ${tilde(paths.logs(opts.home))}.`);
      }
      if (stepFailed) {
        // One clear failure line and the fix. The errors above say what failed.
        extra.push(`The background service was not fully installed. Fix the problem above, then run "warden setup" again. See the logs in ${tilde(paths.logs(opts.home))}.`);
      }
      if (waiting && serverInstalled) {
        extra.push("The Warden server waits for the API key. Add your OpenRouter key with: warden setup");
      }
      out(`${progress(4, word(waiting) + suffix)} ${stepFailed ? "failed" : changed ? "done" : "already done"}`);
      notes(extra);
      if (linger) {
        // First loginctl without sudo (polkit), then sudo. Without a terminal, sudo -n cannot wait for a password.
        const terminal = Boolean((opts.input ?? process.stdin).isTTY);
        if (lingerEnabled(username)) { /* already on */ }
        else if (enableLinger(username, { terminal, beforeSudo: () => { if (terminal) notes(["Turning on linger needs sudo. sudo can ask for your password."]); } })) {
          notes(["Warden keeps running after you log out."]);
        } else notes([`Warden could not turn on linger, so it stops when you log out. To change that: sudo loginctl enable-linger ${username}`]);
      }
    }
  }

  // [5/5] The first agent token. Its value is never printed here.
  {
    const line = progress(5, `Creating an access token for ${agentName(agentId)}`);
    const cfg = configOrNull(opts.home);
    if (opts.skip.has("agent")) out(`${line} skipped`);
    else if (!cfg || !existsSync(paths.db(cfg))) { out(`${line} skipped`); notes(["The data folder is not set up yet."]); }
    else {
      try {
        const db = openDb(paths.db(cfg));
        let created = false;
        try {
          const agents = new AgentStore(db);
          if (!agents.get(agentId)) {
            db.transaction(() => {
              const path = paths.agentToken(agentId);
              if (existsSync(path)) throw new Error(`A saved token file already exists for ${agentId}: ${path}`);
              privateWrite(path, agents.add(agentId, { approvalMode: "client" }).token + "\n");
            }).immediate();
            created = true;
          }
        } finally { db.close(); }
        out(`${line} ${created ? "done" : "already done"}`);
      } catch (error) {
        out(`${line} failed`);
        notes([(error as Error).message]);
        failed = true;
      }
    }
  }

  // The sources connect only with --connect. Without it, the summary says how to connect them later.
  const sourceIds = sourceList(os.kind, existsSync(paths.reader())).map((s) => s.id);
  if (!opts.skip.has("connect") && config && opts.connect !== undefined) {
    const readerBuilt = existsSync(paths.reader());
    const list = sourceList(os.kind, readerBuilt);
    let picks: Source[] = [];
    const parsed = parseSourcePicks(opts.connect.join(" "), list);
    if (parsed === null) { out(""); out(`Unknown source in --connect. Use: ${list.map((s) => s.id).join(", ")}.`); failed = true; }
    else picks = parsed;
    if (picks.length) loadEnv(opts.home);
    for (const source of picks) {
      try { await connectSource(source, opts, answers, io, out, readerBuilt, os); }
      catch (error) { out(`  ${(error as Error).message}`); }
    }
  }

  // PATH: add the lines from install.sh to the login shell profile, unless --no-path-edit.
  const otherLines = profile.filter((line) => !line.startsWith("export PATH="));
  for (const line of otherLines) out(`  Add this to your shell profile: ${line}`);
  const pathLines = profile.filter((line) => line.startsWith("export PATH="));
  profile.splice(0, profile.length, ...pathLines);
  if (profile.length) {
    const target = profileTarget(process.env.SHELL);
    const manual = () => { for (const line of profile) out(`  Add this to your shell profile: ${line}`); };
    if (!target || opts.noPathEdit) manual();
    else {
      const file = join(homedir(), target.file);
      const wanted = profile.map((line) => profileLineFor(line, target.shell));
      const current = existsSync(file) ? readFileSync(file, "utf8") : "";
      const missing = wanted.filter((line) => !current.split("\n").map((l) => l.trim()).includes(line));
      if (!missing.length) out(`  Your PATH is already set in ~/${target.file}.`);
      else {
        const dirs = profile.map((line) => /^export PATH="(.+):\$PATH"$/.exec(line.trim())?.[1] ?? line).map((d) => d.replace(/^\$HOME/, "~"));
        try {
          mkdirSync(dirname(file), { recursive: true });
          const lead = current && !current.endsWith("\n") ? "\n" : "";
          appendFileSync(file, `${lead}${"\n"}# Added by the Warden installer${"\n"}${missing.join("\n")}${"\n"}`);
          out(`  Added ${dirs.join(" and ")} to your PATH in ~/${target.file}: ${missing.join(" ")}`);
          out(`  Open a new terminal, or run: source ~/${target.file}`);
          out("  (--no-path-edit prints the line and changes no file.)");
        } catch (error) {
          out(`  Could not write ~/${target.file}: ${(error as Error).message}`);
          manual();
        }
      }
    }
    profile.length = 0;
  }

  // The summary. It names files and commands. It never prints a token.
  const final = configOrNull(opts.home);
  out("");
  out(failed ? "Setup finished, but some steps failed. See the lines above." : "Warden is ready.");
  out("");
  const row = (label: string, value: string) => out(`  ${label.padEnd(13)} ${value}`);
  const more = (value: string) => out(`  ${"".padEnd(13)} ${value}`);
  row("Data folder", tilde(opts.home));
  if (final) {
    row("Owner", final.subject.name);
    more('another name: warden setup --interactive --name "Your Name"');
  }
  if (existsSync(paths.agentToken(agentId))) {
    row("Agent token", `saved in ${tilde(paths.agentToken(agentId))}`);
    // pbcopy is macOS only. On Linux the token prints only when the owner asks for it with --print.
    more(os.kind === "macos" ? `copy it with: warden token show ${agentId}` : `show it with: warden token show ${agentId} --print`);
  }
  if (final && servicesInstalled && !opts.skip.has("services") && os.kind !== "other") {
    const serverUp = os.kind === "macos" ? launchdRunning(serverLabel) : systemdActive(serverLabel);
    if (serverUp) row("Server", "Warden server (running)");
    else if (!envHasKey(opts.home)) row("Server", "Warden server (installed, waits for the API key)");
    else row("Server", "Warden server (installed, not running)");
  }
  if (final) {
    const [url, ...tailnet] = dashboardUrls(final);
    if (final.web.service && webRunning) row("Dashboard", `${url} (running)`);
    else if (final.web.service && servicesInstalled) row("Dashboard", `${url} (installed, not running)`);
    else row("Dashboard", url!);
    if (!final.web.service) {
      more("start it with: warden web serve");
      more("run it as a service: warden setup --dashboard");
    } else if (!webRunning && servicesInstalled) more("check it with: warden doctor");
    else if (!webRunning) more("start it with: warden setup");
    for (const other of tailnet) more(`also on your tailnet: ${other}`);
    more("sign in with:  warden token show web");
  }
  for (const line of profile) out(`  Add this to your shell profile: ${line}`);
  out("");
  out("To finish:");
  const steps: string[] = [];
  if (!envHasKey(opts.home)) steps.push("Add your OpenRouter key with: warden setup");
  steps.push("Check that all is well: warden doctor");
  if (!opts.skip.has("connect") && opts.connect === undefined) steps.push(`Connect a source when you want: warden setup --connect NAME (${sourceIds.join(", ")})`);
  if (servicesInstalled) steps.push(`Check the service: ${statusCommand}`);
  steps.forEach((s, i) => out(`  ${i + 1}. ${s}`));
  return failed ? 1 : 0;
}

/** One source from the optional list. Each runs the same command that the owner can run by hand. */
async function connectSource(source: Source, opts: InteractiveOptions, answers: Answers, io: { out(s: string): void; err(s: string): void; prompt(q: string): Promise<string> },
  out: (s: string) => void, readerBuilt: boolean, os: OsInfo): Promise<void> {
  if (source.id === "google") {
    const address = opts.googleAddress ?? await answers.ask("  Google address: ");
    if (!address) { out("  No address given. Google is not connected."); return; }
    out("  Opening the browser to sign in to Google...");
    await runCli(["google", "connect", address, "--id", googleAccountId(address)], io);
    return;
  }
  if (source.id === "granola" || source.id === "notion") {
    out(`  Opening the browser to sign in to ${source.label}...`);
    await runCli([source.id, "connect"], io);
    return;
  }
  // WhatsApp (macOS): build the reader when it is missing, install its service, then check it.
  if (!readerBuilt) {
    if (!hasCommand("cargo")) {
      out("  WhatsApp needs Rust (cargo) to build its reader. Install Rust from https://rustup.rs, then run warden setup again.");
      return;
    }
    out("  Building the WhatsApp reader. This takes a few minutes...");
    const built = spawnSync(process.execPath, [paths.script("build-reader.mjs")], { stdio: "inherit", env: process.env });
    if (built.status !== 0) { out("  The reader build failed. The other parts of Warden still work."); return; }
    const config = configOrNull(opts.home);
    if (config && !opts.skip.has("services") && os.kind === "macos") {
      const spec = plannedServices(opts, os, config).find((p) => p.name === "whatsapp")?.spec;
      if (spec) await installLaunchdService(spec, { quiet: true });
    }
    out(`  Give Full Disk Access to ${paths.reader()}, then run warden whatsapp check.`);
    return;
  }
  await runCli(["whatsapp", "check"], io);
}

/**
 * The data folder. Setup uses the folder from --home, WARDEN_HOME or the default without a question. It asks only when
 * that folder cannot be used. null means stop: the folder cannot be used and no other answer can come.
 */
async function pickHome(opts: InteractiveOptions, answers: Answers, out: (s: string) => void): Promise<string | null> {
  let candidate = resolveHomeInput("", { cwd: process.cwd(), userHome: homedir(), fallback: opts.home });
  for (;;) {
    const verdict = judgeHome(probeHome(candidate));
    const final = opts.homeFromFlag || answers.finished;
    if (verdict.kind === "new" || verdict.kind === "reuse") return candidate;
    if (verdict.kind === "error") out(verdict.message);
    else {
      out(`Warning: ${verdict.message} Warden adds its files beside them.`);
      if (await answers.yesNo("Use this folder anyway?", false)) return candidate;
    }
    if (final) return null;
    const answer = await answers.ask("Data folder for Warden (press Enter to stop): ", "");
    if (!answer) return null;
    candidate = resolveHomeInput(answer, { cwd: process.cwd(), userHome: homedir(), fallback: opts.home });
  }
}
