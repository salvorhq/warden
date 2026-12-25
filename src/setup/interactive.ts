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
import { doctorRows } from "../cli/doctor.js";
import { CancelledError, Prompter, type InStream } from "../cli/prompts.js";
import { browserOpener, open, type IO } from "../cli/shared.js";
import { clean, createUi, plainUi, type CardRow, type OutStream } from "../cli/ui.js";
import { localMcpUrl } from "../cli/web.js";
import { loadConfig, type Config } from "../config.js";
import { openDb } from "../db.js";
import type { Health } from "../doctor.js";
import { stableNodePath } from "../node-path.js";
import { privateWrite, savedToken } from "../token-files.js";
import { agentConfig, agentIdProblem, agentPick, AGENT_PICKS, NO_MCP_URL, type AgentPick } from "./agent-config.js";
import { connectSource, isRemote, readerInstalled, type ConnectDeps, type SourceResult } from "./connect.js";
import { probeHome, tilde } from "./home.js";
import { initHome } from "./init.js";
import { paths } from "./paths.js";
import { detectOs, gecosName, judgeHome, keyPlan, LINUX_NOTE, ownerNameDefault, parseSourcePicks, parseYesNo, profileLineFor, profileTarget, progress,
  questionsHeader, resolveHomeInput, serviceAction, shellExportLine, sourceList, wardenCommand, type OsInfo, type ServiceAction, type Source, type StepId } from "./plan.js";
import { enableLinger, installLaunchdService, installSystemdService, launchdLoaded, launchdOwnership, launchdRunning, lingerEnabled, systemdActive, systemdOwnership,
  type Ownership, type ServiceSpec } from "./services.js";
import { plainView, richView, type RichView, type SetupView } from "./wizard-view.js";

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
  installCommand?: (home: string, say?: (line: string) => void) => void;
  /** --verbose: show the output of builds and connect commands. */
  verbose?: boolean;
  input?: InStream;
  /** Collect the plain lines. Setup then shows the plain view. */
  out?: (line: string) => void;
  /** The terminal. Default: stdout. It decides between the wizard and the plain lines. */
  output?: OutStream;
  env?: Record<string, string | undefined>;
  /** System facts and actions. Tests and the preview replace them, so nothing reaches launchd, systemd or a browser. */
  system?: SetupSystem;
}

export interface SetupSystem {
  fullName?: () => string | null;
  username?: string;
  platform?: string;
  services?: ServiceHost;
  /** Run a warden command in this process. */
  run?: (argv: string[], io: IO) => Promise<number>;
  health?: (only?: string) => Promise<Health[]>;
  connect?: Partial<Pick<ConnectDeps, "openUrl" | "remote" | "readerBuilt" | "buildReader" | "hasCargo">>;
}

/** The service manager: launchd on macOS, systemd on Linux. */
export interface ServiceHost {
  owner(label: string, home: string): Ownership;
  /** The manager knows the service and has it loaded. */
  loaded(label: string): boolean;
  /** The service has a running process. */
  running(label: string): boolean;
  install(spec: ServiceSpec, start: boolean): Promise<void>;
  /** The time that a service gets before setup believes that it runs. */
  settleMs: number;
  lingerEnabled(user: string): boolean | null;
  enableLinger(user: string, opts: { terminal: boolean; beforeSudo?: () => void }): boolean;
}

function serviceHost(macos: boolean): ServiceHost {
  const common = { settleMs: 2000, lingerEnabled, enableLinger: (user: string, o: { terminal: boolean; beforeSudo?: () => void }) => enableLinger(user, o) };
  return macos
    ? { ...common, owner: (label, home) => launchdOwnership(label, home), loaded: launchdLoaded, running: launchdRunning, install: (spec, start) => installLaunchdService(spec, { start, quiet: true }) }
    : { ...common, owner: (label, home) => systemdOwnership(label, home), loaded: systemdActive, running: systemdActive, install: async (spec, start) => installSystemdService(spec, { start, quiet: true }) };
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

function configOrNull(home: string): Config | null {
  return existsSync(paths.config(home)) ? loadConfig(paths.config(home)) : null;
}

function envHasKey(home: string): boolean {
  const path = paths.env(home);
  return existsSync(path) && Boolean(parseEnv(readFileSync(path, "utf8")).OPENROUTER_API_KEY);
}

/** Set values in .env, the same way the scripted setup does. Other lines stay. */
function saveEnv(home: string, values: Record<string, string>): void {
  const path = paths.env(home);
  let text = existsSync(path) ? readFileSync(path, "utf8") : "";
  for (const [name, value] of Object.entries(values)) {
    if (!value || /[\r\n]/.test(value)) throw new Error(name === "OPENROUTER_API_KEY" ? "The API key must be one non-empty line." : `${name} must be one non-empty line.`);
    text = text.split("\n").filter((line) => !new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(line)).join("\n") + `\n${name}=${JSON.stringify(value)}\n`;
  }
  privateWrite(path, text);
  chmodSync(path, 0o600);
}
const saveApiKey = (home: string, key: string): void => saveEnv(home, { OPENROUTER_API_KEY: key });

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

function packageVersion(): string {
  try { return (JSON.parse(readFileSync(`${paths.packageRoot()}/package.json`, "utf8")) as { version?: string }).version ?? ""; } catch { return ""; }
}

interface PlannedService { name: "server" | "web" | "whatsapp"; spec: ServiceSpec }

const serviceBase = (opts: InteractiveOptions) =>
  ({ home: opts.home, prefix: process.env.WARDEN_SERVICE_PREFIX?.trim() || "", cwd: paths.packageRoot(), keepAlive: true });

/** The WhatsApp reader as a service (macOS). */
function readerSpec(opts: InteractiveOptions, config: Config): ServiceSpec {
  return { ...serviceBase(opts), label: paths.serviceLabel("whatsapp"), args: [paths.reader(), "--db", paths.whatsappDb(config), "--socket", paths.whatsappSocket(config)] };
}

function plannedServices(opts: InteractiveOptions, os: OsInfo, config: Config): PlannedService[] {
  const node = stableNodePath();
  const cli = paths.cli();
  const base = serviceBase(opts);
  const out: PlannedService[] = [];
  if (os.kind === "macos" && existsSync(paths.reader())) out.push({ name: "whatsapp", spec: readerSpec(opts, config) });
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
  const input: InStream = opts.input ?? process.stdin;
  const ui = opts.out ? plainUi() : createUi({ stream: opts.output ?? process.stdout, ...(opts.env ? { env: opts.env } : {}) });
  // Questions need a person at both ends. --defaults on a terminal gets the wizard's look and asks nothing.
  const guided = ui.rich && Boolean(input.isTTY) && Boolean((opts.output ?? process.stdout).isTTY) && !opts.defaults;
  const view = ui.rich && (guided || opts.defaults) ? richView(ui) : plainView(out);
  const answers = new Answers(input, opts.defaults, out);
  const prompter = guided ? new Prompter(input, ui) : undefined;
  try {
    return await setupFlow(opts, { answers, view, out, input, ...(prompter ? { prompter } : {}) });
  } catch (error) {
    if (!(error instanceof CancelledError) || !view.rich) throw error;
    (view as RichView).outro("Setup stopped. Run warden setup to continue. What is done stays.");
    return 130;
  } finally { answers.close(); prompter?.close(); }
}

interface Stage {
  answers: Answers;
  view: SetupView;
  /** Only with a person at a terminal. */
  prompter?: Prompter;
  /** The plain lines. The rich view does not use it. */
  out: (line: string) => void;
  input: InStream;
}

/** Every doctor row, or the rows of one source, on the data folder of this setup. A check never creates the database. */
async function currentHealth(only?: string): Promise<Health[]> {
  const config = loadConfig();
  if (!hasDb(config)) {
    const rows: Health[] = only ? [] : [{ source: "database", status: "fail", detail: "it does not exist yet", fix: "warden setup" }];
    // These two checks do not open the database.
    const noApp = () => { throw new Error("The database does not exist yet."); };
    for (const part of ["service", "whatsapp"]) if (!only || only === part) rows.push(...await doctorRows(part, config, noApp));
    return rows;
  }
  const opened: ReturnType<typeof open>[] = [];
  try {
    return await doctorRows(only, config, () => { const o = open(); opened.push(o); return o; });
  } finally { for (const { app } of opened) app.close(); }
}

/** openDb creates a missing file, so code that only looks checks this first. */
const hasDb = (config: Config): boolean => existsSync(paths.db(config));

/** The data folder for commands to copy, when it is not the default. */
const otherHome = (home: string): string | undefined => home === paths.defaultHome() ? undefined : home;

function googleAccounts(): { id: string; address: string }[] {
  if (!hasDb(loadConfig())) return [];
  const { app } = open();
  try { return app.emailAccounts.list().map(({ id, address }) => ({ id, address })); } finally { app.close(); }
}

async function setupFlow(opts: InteractiveOptions, stage: Stage): Promise<number> {
  const { answers, view, prompter, out } = stage;
  const rich = view.rich ? view as RichView : undefined;
  const platform = opts.system?.platform ?? process.platform;
  const os = detectOs(platform, platform === "linux" && existsSync("/etc/os-release") ? readFileSync("/etc/os-release", "utf8") : "");
  const macos = os.kind === "macos";
  const host = opts.system?.services ?? serviceHost(macos);
  const run = opts.system?.run ?? runCli;
  const health = opts.system?.health ?? currentHealth;
  /** initHome prints internal details (resources, next commands). Setup shows its own lines. */
  const quiet = { out: () => {}, err: () => {} };
  const username = opts.system?.username ?? userInfo().username;
  const machine = "this computer";
  const agentId = opts.agent ?? "claude-code";
  let failed = false;
  /** A source that the owner named in --connect is not connected. */
  let connectFailed = false;
  const reserved = agentIdProblem(agentId);
  if (reserved) {
    if (rich) rich.step("fail", "Setup stopped", reserved); else out(`Setup stopped. ${reserved}`);
    return 1;
  }
  const profile = [...(opts.profileLines ?? [])];

  if (rich) {
    rich.intro(packageVersion());
    if (os.kind === "linux") rich.notes([LINUX_NOTE]);
    if (!opts.afterInstall) rich.step("done", "This computer is ready", `Node.js ${process.version}`);
  } else if (!opts.afterInstall) plainOverview(opts, os, machine, agentId, out);

  // The data folder is not asked on the default path. Setup asks only when the folder cannot be used.
  if (!opts.skip.has("home") || opts.homeFromFlag) {
    const home = await pickHome(opts, stage);
    if (home === null) {
      const stopped = "Setup stopped. Choose another data folder and run warden setup again.";
      if (rich) rich.outro(stopped); else out(stopped);
      return 1;
    }
    opts.home = home;
    process.env.WARDEN_HOME = home;
  }
  const defaultName = () => ownerNameDefault({ fullName: (opts.system?.fullName ?? (() => systemFullName(username)))(), username });
  if (rich && prompter && !opts.skip.has("home")) await confirmPlan(opts, stage, rich, prompter, os, defaultName);
  if ((!opts.skip.has("home") || opts.homeFromFlag) && opts.home !== paths.defaultHome()) profile.push(shellExportLine(opts.home));

  // The owner name comes from --name, the plan or the account, and linger is on unless --no-linger.
  const config0 = configOrNull(opts.home);
  const name = opts.name ?? (config0 ? undefined : defaultName());
  const linger = os.kind === "linux" && !opts.skip.has("services") && opts.linger !== false;
  const newKey = await askApiKey(opts, stage, rich);
  if (!rich) out("");

  // [3/5] The data folder, the config, the database and the API key.
  if (opts.skip.has("home")) view.task(3, "Setting up your data folder", "Data folder").end("skipped");
  else {
    const task = view.task(3, "Setting up your data folder", "Data folder");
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
        changed = true;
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
        try { if (rich) opts.installCommand(opts.home, (line) => extra.push(line)); else opts.installCommand(opts.home); } catch (error) { extra.push((error as Error).message); }
      }
      task.end(changed ? "done" : "already done", extra, tilde(opts.home));
    } catch (error) {
      task.end("failed", [(error as Error).message]);
      failed = true;
    }
  }

  const config = configOrNull(opts.home);
  const services = await setupServices(opts, stage, { os, host, config, linger, username });
  if (services.failed) failed = true;

  const sources = sourceList(os.kind, (opts.system?.connect?.readerBuilt ?? readerInstalled)());
  /** The server reads .env once, at its start. It needs the new Google client before the first sign-in ends. */
  const restartServer = async (): Promise<void> => {
    const server = config && plannedServices(opts, os, config).find((p) => p.name === "server")?.spec;
    if (!server || !services.installed || !host.running(server.label)) return;
    try { await host.install(server, true); if (rich) rich.step("done", "Warden restarted", "it now has your Google client"); }
    catch (error) {
      failed = true;
      const problem = clean((error as Error).message);
      if (rich) {
        rich.step("fail", "Warden did not restart", problem);
        rich.notes(["Your Google client is saved, but the server does not have it yet. Restart it with:"]);
        rich.copy([wardenCommand("service restart", otherHome(opts.home))]);
      } else view.say(`Warden did not restart: ${problem}. Run: ${wardenCommand("service restart", otherHome(opts.home))}`);
    }
  };
  const connectDeps: ConnectDeps = {
    home: opts.home, view, ...(prompter ? { prompter } : {}), ...(opts.googleAddress ? { googleAddress: opts.googleAddress } : {}),
    plainIo: { out, err: (s) => console.error(s), noInput: true }, ...(stage.input.isTTY && !opts.defaults ? { ask: (q: string) => answers.ask(q) } : {}),
    run, health, googleAccounts, saveEnv: async (values) => { saveEnv(opts.home, values); await restartServer(); },
    openUrl: browserOpener({ out, err: () => {} }), remote: isRemote(), readerBuilt: readerInstalled, ...(opts.verbose ? { verbose: true } : {}),
    startReader: async () => {
      const current = configOrNull(opts.home);
      const spec = current && macos && !opts.skip.has("services") ? readerSpec(opts, current) : undefined;
      if (spec) await host.install(spec, true);
      return Boolean(spec);
    },
    ...opts.system?.connect,
  };

  let results: SourceResult[] = [];
  // A sign-in or an agent would create an empty database, and a later setup would then not fill it.
  const ready = config !== null && hasDb(config);
  if (!(rich && prompter) && firstAgent(opts, view, agentId)) failed = true;
  if (opts.connect !== undefined) {
    if (opts.skip.has("connect")) { /* --skip wins */ }
    else if (!ready) {
      if (opts.connect.length) { view.say("No source is connected: the data folder is not set up yet. Run warden setup without --skip home."); connectFailed = true; }
    } else {
      const listed = await connectListed(opts, sources, connectDeps);
      if (listed === null) failed = true;
      else {
        results = listed;
        // The owner named these sources, so a missing prerequisite (such as Rust) is a failure too.
        connectFailed = results.some((r) => r.state !== "connected");
      }
    }
  } else if (rich && prompter && ready) results = await pickAndConnect(opts, rich, prompter, os, sources, connectDeps);
  if (rich && prompter && config) {
    if (!ready) rich.step("warn", "No sources or agents yet", "The data folder is not set up yet. Run warden setup without --skip home.");
    else if (await pickAgents(opts, rich, prompter, config, macos)) failed = true;
  }

  updateProfile(profile, opts, view);

  // Without the services, or without the API key, the server is not expected to run.
  const serverExpected = services.installed && !opts.skip.has("services") && envHasKey(opts.home);
  /** The failed server row, or undefined. A server that just started gets a moment before the second look. */
  const serverProblem = async (rows: readonly Health[]): Promise<Health | undefined> => {
    const failedRow = (list: readonly Health[]) => list.find((r) => r.source === "warden" && r.status === "fail");
    const first = serverExpected ? failedRow(rows) : undefined;
    if (!first) return undefined;
    await new Promise((resolve) => setTimeout(resolve, host.settleMs));
    let again: Health[];
    // A second look that breaks does not undo the failure of the first look.
    try { again = await health("service"); } catch { return first; }
    return again.some((r) => r.source === "warden") ? failedRow(again) : first;
  };
  let serverDown: boolean;
  if (rich) serverDown = await richSummary(opts, rich, { failed, connectFailed, results, services, sources, health, serverExpected, serverProblem });
  else {
    serverDown = serverExpected && Boolean(await serverProblem(await health("service")));
    plainSummary(opts, out, { failed: failed || connectFailed, serverDown, results, services, agentId, macos, os, host, sources });
  }
  return failed || connectFailed || serverDown ? 1 : 0;
}

/** What setup will do, and steps 1 and 2, in plain lines. install.sh prints its own. */
function plainOverview(opts: InteractiveOptions, os: OsInfo, machine: string, agentId: string, out: (line: string) => void): void {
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

/** The defaults in one card and one question. The owner changes them only when they want to. */
async function confirmPlan(opts: InteractiveOptions, stage: Stage, rich: RichView, prompter: Prompter, os: OsInfo, defaultName: () => string): Promise<void> {
  const canServe = os.kind !== "other";
  for (;;) {
    const config = configOrNull(opts.home);
    const name = opts.name ?? config?.subject.name ?? defaultName();
    const services = canServe && !opts.skip.has("services");
    const dashboard = services && !opts.skip.has("dashboard") && (config ? config.web.service || opts.dashboard === true : opts.dashboard !== false);
    rich.card(config ? "Your Warden" : "Your setup", [
      { label: "Owner", value: name },
      { label: "Data folder", value: `${tilde(opts.home)}${config ? "" : ", private to your user"}` },
      { label: "Warden", value: services ? `runs in the background, ${os.kind === "linux" && opts.linger !== false ? "also after you log out" : "starts at login"}` : "starts only when you run it" },
      { label: "Dashboard", value: dashboard ? `http://127.0.0.1:${config?.web.port ?? 7420}/` : "off" },
    ]);
    const choice = await prompter.select({ message: config ? "Continue with this setup?" : "Use these settings?", initial: "yes",
      options: [{ value: "yes", label: config ? "Continue" : "Yes, set up Warden" }, { value: "change", label: "Change something" }] });
    if (choice === "yes") return;
    if (!opts.homeFromFlag) {
      const answer = await prompter.text({ message: "Data folder", initial: tilde(opts.home) });
      const home = await pickHome({ ...opts, home: resolveHomeInput(answer, { cwd: process.cwd(), userHome: homedir(), fallback: opts.home }) }, stage);
      if (home) { opts.home = home; process.env.WARDEN_HOME = home; }
    }
    const next = configOrNull(opts.home);
    const suggested = next?.subject.name ?? opts.name ?? defaultName();
    const typed = await prompter.text({ message: "Owner name", hint: "The person whose data Warden protects.", initial: suggested });
    if (typed !== next?.subject.name) opts.name = typed; else delete opts.name;
    if (!canServe) continue;
    if (await prompter.confirm({ message: "Run Warden in the background?", initial: services })) opts.skip.delete("services"); else opts.skip.add("services");
    if (!opts.skip.has("services") && !next?.web.service) opts.dashboard = await prompter.confirm({ message: "Run the dashboard in the background too?", initial: opts.dashboard ?? !next });
  }
}

/** The OpenRouter key from a file, the shell or the owner. undefined: nothing to save. */
async function askApiKey(opts: InteractiveOptions, { answers, prompter, out }: Stage, rich?: RichView): Promise<string | undefined> {
  if (opts.skip.has("home")) return undefined;
  const key = keyPlan({ saved: envHasKey(opts.home), file: opts.apiKeyFile, shellKey: process.env.OPENROUTER_API_KEY });
  if (key.kind === "saved") return undefined;
  if (key.kind === "file") return readFileSync(key.path, "utf8").trim();
  if (key.kind === "shell" && opts.useShellKey) return process.env.OPENROUTER_API_KEY!.trim();
  const notSaved = "Not saved: give --use-shell-key to save it.";
  if (prompter) {
    if (key.kind === "shell" && await prompter.confirm({ message: `Use the OpenRouter API key from your shell (${key.masked})?`, initial: true })) return process.env.OPENROUTER_API_KEY!.trim();
    return await prompter.password({ message: "OpenRouter API key", hint: "A model checks the purpose of each request. Get a key at https://openrouter.ai/keys", empty: "add it later" }) || undefined;
  }
  if (rich) {
    if (key.kind === "shell") rich.step("warn", `Your shell has an OpenRouter API key (${key.masked})`, notSaved);
    return undefined;
  }
  out(""); out(questionsHeader(1));
  if (key.kind === "shell") {
    out(`  Your shell has an OpenRouter API key: ${key.masked}`);
    if (answers.finished) { out(`  Use the key from your shell? ${notSaved}`); return undefined; }
    const yes = await answers.yesNo("  Use the key from your shell?", true);
    // An empty line (Enter) takes the shown default, yes. The end of input is no answer, so it never saves the key.
    if (answers.finished) { out(`  No answer. ${notSaved}`); return undefined; }
    if (yes) return process.env.OPENROUTER_API_KEY!.trim();
  }
  return await answers.ask("  OpenRouter API key (hidden, press Enter to add it later): ", "", true) || undefined;
}

interface ServicesResult { failed: boolean; installed: boolean; webRunning: boolean }

/** [4/5] The background services. They install without a question. The server waits for the API key. */
async function setupServices(opts: InteractiveOptions, { view, input }: Stage,
  { os, host, config, linger, username }: { os: OsInfo; host: ServiceHost; config: Config | null; linger: boolean; username: string }): Promise<ServicesResult> {
  const result: ServicesResult = { failed: false, installed: false, webRunning: false };
  const hasKey = envHasKey(opts.home);
  const suffix = os.kind === "linux" ? " (systemd)" : "";
  // The plain line says what happens, so it needs to know first whether the server waits.
  const waits = !hasKey && config !== null && !opts.skip.has("services") && os.kind !== "other" && host.owner(paths.serviceLabel("server"), opts.home) !== "other";
  const task = view.task(4, (waits ? "Installing the background service" : "Starting the background service") + (os.kind === "other" ? "" : suffix), "Background service");
  if (opts.skip.has("services")) { task.end("skipped"); return result; }
  if (os.kind === "other") { task.end("skipped", [`Background services need macOS or Linux. This system is ${process.platform}.`]); return result; }
  if (!config) { task.end("skipped", ["The data folder is not set up yet."]); return result; }
  const extra: string[] = [];
  let changed = false;
  let serverInstalled = false;
  let serverIdle = false;
  const planned = plannedServices(opts, os, config);
  for (const { name: kind, spec } of planned) {
    const own = host.owner(spec.label, opts.home);
    const action: ServiceAction = serviceAction({ owner: own, running: own === "ours" && host.loaded(spec.label), needsKey: kind === "server", hasKey });
    if (action === "refuse") { extra.push(`${spec.label} belongs to another Warden install. Not changed. Set WARDEN_SERVICE_PREFIX for a second install.`); result.failed = true; continue; }
    if (action === "none") { if (kind === "web") result.webRunning = true; result.installed = true; if (kind === "server") { serverInstalled = true; serverIdle = !host.running(spec.label); } continue; }
    try {
      const start = action === "install-and-start";
      await host.install(spec, start);
      changed = result.installed = true;
      if (kind === "server") serverInstalled = true;
      if (kind === "web" && start) result.webRunning = true;
      if (kind === "whatsapp") extra.push(`Give Full Disk Access to ${paths.reader()}, then run warden whatsapp check.`);
    } catch (error) { extra.push((error as Error).message); result.failed = true; }
  }
  // A dashboard that fails at start (for example, its port is in use) must not show as running. Give it a moment.
  const web = planned.find((p) => p.name === "web");
  if (web && result.webRunning) {
    await new Promise((resolve) => setTimeout(resolve, host.settleMs));
    result.webRunning = host.running(web.spec.label);
    if (!result.webRunning) extra.push(`The dashboard did not start. See the log in ${tilde(paths.logs(opts.home))}.`);
  }
  if (result.failed) {
    // One clear failure line and the fix. The errors above say what failed.
    extra.push(`The background service was not fully installed. Fix the problem above, then run "warden setup" again. See the logs in ${tilde(paths.logs(opts.home))}.`);
  }
  if (waits && serverInstalled) extra.push("The Warden server waits for the API key. Add your OpenRouter key with: warden setup");
  task.end(result.failed ? "failed" : changed ? "done" : "already done", extra, waits ? "installed" : serverIdle ? "installed, but the server does not run" : result.webRunning ? "Warden and the dashboard run" : "Warden runs");
  if (linger) {
    // First loginctl without sudo (polkit), then sudo. Without a terminal, sudo -n cannot wait for a password.
    const terminal = Boolean(input.isTTY);
    if (host.lingerEnabled(username)) { /* already on */ }
    else if (host.enableLinger(username, { terminal, beforeSudo: () => { if (terminal) view.notes(["Turning on linger needs sudo. sudo can ask for your password."]); } })) {
      view.notes(["Warden keeps running after you log out."]);
    } else view.notes([`Warden could not turn on linger, so it stops when you log out. To change that: sudo loginctl enable-linger ${username}`]);
  }
  return result;
}

/** Create the agent and save its token, or keep the agent that exists. The token is never printed. */
function ensureAgent(config: Config, id: string, client?: AgentPick["client"]): "created" | "kept" | "token not saved here" {
  const db = openDb(paths.db(config));
  try {
    const agents = new AgentStore(db);
    if (agents.get(id)) {
      try { return agents.verify(savedToken(id).token)?.id === id ? "kept" : "token not saved here"; } catch { return "token not saved here"; }
    }
    db.transaction(() => {
      const path = paths.agentToken(id);
      if (existsSync(path)) throw new Error(`A saved token file already exists for ${id}: ${path}`);
      privateWrite(path, agents.add(id, { approvalMode: "client", ...(client ? { client } : {}) }).token + "\n");
    }).immediate();
    return "created";
  } finally { db.close(); }
}

/** [5/5] The first agent token, without a question. True when it failed. */
function firstAgent(opts: InteractiveOptions, view: SetupView, agentId: string): boolean {
  const task = view.task(5, `Creating an access token for ${agentName(agentId)}`, `Access token for ${agentName(agentId)}`);
  const config = configOrNull(opts.home);
  if (opts.skip.has("agent")) task.end("skipped");
  else if (!config || !existsSync(paths.db(config))) task.end("skipped", ["The data folder is not set up yet."]);
  else {
    try { task.end(ensureAgent(config, agentId) === "created" ? "done" : "already done"); }
    catch (error) { task.end("failed", [(error as Error).message]); return true; }
  }
  return false;
}

/** --connect: the listed sources, without a question about which. A source that fails does not stop the others. null for an unknown name. */
async function connectListed(opts: InteractiveOptions, sources: Source[], deps: ConnectDeps): Promise<SourceResult[] | null> {
  // WhatsApp is a known source that only macOS has. Elsewhere it fails by name, and the other sources still connect.
  const known: Source[] = sources.some((s) => s.id === "whatsapp") ? sources : [...sources, { id: "whatsapp", label: "WhatsApp" }];
  const picks = parseSourcePicks(opts.connect!.join(" "), known);
  if (picks === null) {
    deps.view.say("");
    const line = `Unknown source in --connect. Use: ${sources.map((s) => s.id).join(", ")}.`;
    if (deps.view.rich) deps.view.say(line); else deps.plainIo.out(line);
    return null;
  }
  const results: SourceResult[] = [];
  for (const source of picks) {
    if (sources.includes(source)) { results.push(await connectSource(source, deps)); continue; }
    const detail = "it needs macOS";
    if (deps.view.rich) (deps.view as RichView).step("fail", "WhatsApp is not connected", detail); else deps.view.say(`WhatsApp is not connected: ${detail}.`);
    results.push({ id: source.id, state: "failed", detail });
  }
  return results;
}

const SOURCE_HINT: Readonly<Record<Source["id"], string>> = Object.freeze({
  google: "Gmail, Calendar and Drive", granola: "meeting notes, read only", notion: "your workspace, every change asks you", whatsapp: "your chats, read only",
});

/** The source picker, then each sign-in. A source that fails does not stop the others. */
async function pickAndConnect(opts: InteractiveOptions, rich: RichView, prompter: Prompter, os: OsInfo, sources: Source[], deps: ConnectDeps): Promise<SourceResult[]> {
  if (opts.skip.has("connect")) return [];
  const busy = rich.busy("Looking at your sources...");
  const state = new Map<Source["id"], "connected" | "attention">();
  try {
    for (const { id } of sources) {
      // The reader check can take a minute, so the list only looks for the reader itself.
      if (id === "whatsapp") { if (deps.readerBuilt()) state.set(id, "connected"); continue; }
      try { const rows = await deps.health(id); if (rows.length && !rows.some((r) => r.unset)) state.set(id, rows.some((r) => r.status === "fail") ? "attention" : "connected"); }
      catch { /* the list still works without the state */ }
    }
  } finally { busy.stop(); }
  const hint = (id: Source["id"]) => {
    const now = state.get(id);
    if (now === "attention") return "needs attention, select it to sign in again";
    if (now) return id === "google" ? "connected, select it to add an account" : id === "whatsapp" ? "set up, select it to check it" : "connected, select it to sign in again";
    return id === "whatsapp" ? `${SOURCE_HINT[id]}, builds a small reader with Rust` : SOURCE_HINT[id];
  };
  const options = sources.map((s) => ({ value: s.id, label: s.id === "whatsapp" ? "WhatsApp" : s.label, hint: hint(s.id), disabled: false }));
  if (os.kind !== "macos") options.push({ value: "whatsapp", label: "WhatsApp", hint: "macOS only", disabled: true });
  const picked = await prompter.multiselect({ message: "Which sources do you want to connect?", hint: "Your agents ask Warden, and Warden asks you. You can add more later.", options });
  const results: SourceResult[] = [];
  for (const id of picked) results.push(await connectSource({ id, label: options.find((o) => o.value === id)!.label }, deps));
  return results;
}

/** The agent picker, a token for each agent, and its config to copy. Setup changes no config file of an agent. True when one failed. */
async function pickAgents(opts: InteractiveOptions, rich: RichView, prompter: Prompter, config: Config, macos: boolean): Promise<boolean> {
  if (opts.skip.has("agent")) return false;
  const home = otherHome(opts.home);
  const known = knownAgents(config);
  let picks: AgentPick[];
  if (opts.agent) picks = [agentPick(opts.agent)];
  else {
    const picked = await prompter.multiselect({ message: "Which agents do you use?", hint: "Each one gets its own token, so you always see which agent asked.",
      options: AGENT_PICKS.map((p) => ({ value: p.id, label: p.label, hint: known.has(p.id) ? "has a token, select it to show its config" : p.hint })),
      // A second run starts with nothing selected, so Enter goes on.
      initial: known.size ? [] : ["claude-code"] });
    picks = AGENT_PICKS.filter((p) => picked.includes(p.id));
  }
  const url = localMcpUrl(config) ?? NO_MCP_URL;
  let shown = false;
  let failed = false;
  for (const pick of picks) {
    try {
      const state = ensureAgent(config, pick.id, pick.client);
      if (state === "token not saved here") {
        rich.step("warn", `${pick.label} has a token, but it is not saved on this computer`);
        rich.notes(["To make a new one (the old one stops):"]);
        rich.copy([wardenCommand(`token rotate ${pick.id}`, home)]);
        continue;
      }
      rich.config(pick.label, agentConfig(pick, { url, macos: macos && !isRemote(), ...(home === undefined ? {} : { home }) }));
      rich.step("done", `${pick.label} ${state === "created" ? "has its token" : "keeps its token"}`, `saved in ${tilde(paths.agentToken(pick.id))}`);
      shown = true;
    } catch (error) { rich.step("fail", `No token for ${pick.label}`, (error as Error).message); failed = true; }
  }
  if (url === NO_MCP_URL && shown) rich.notes([`Replace ${NO_MCP_URL} with the address of the proxy in front of the Warden socket.`]);
  return failed;
}

function knownAgents(config: Config): Set<string> {
  if (!hasDb(config)) return new Set();
  const db = openDb(paths.db(config));
  try { return new Set(new AgentStore(db).list().map((a) => a.id)); } finally { db.close(); }
}

/** PATH: add the lines from install.sh to the login shell profile, unless --no-path-edit. */
function updateProfile(profile: string[], opts: InteractiveOptions, view: SetupView): void {
  const isPath = (line: string) => line.startsWith("export PATH=");
  // The wizard wraps its text, so a line to copy gets its own block. It can hold a path with two spaces in a row.
  const add = (line: string) => {
    if (view.rich) { view.say("Add this to your shell profile:"); (view as RichView).copy([line]); } else view.say(`Add this to your shell profile: ${line}`);
  };
  for (const line of profile.filter((l) => !isPath(l))) add(line);
  const pathLines = profile.filter(isPath);
  if (!pathLines.length) return;
  const target = profileTarget(process.env.SHELL);
  const manual = () => { for (const line of pathLines) add(line); };
  if (!target || opts.noPathEdit) return manual();
  const file = join(homedir(), target.file);
  const wanted = pathLines.map((line) => profileLineFor(line, target.shell));
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const missing = wanted.filter((line) => !current.split("\n").map((l) => l.trim()).includes(line));
  if (!missing.length) return view.say(`Your PATH is already set in ~/${target.file}.`);
  const dirs = pathLines.map((line) => /^export PATH="(.+):\$PATH"$/.exec(line.trim())?.[1] ?? line).map((d) => d.replace(/^\$HOME/, "~"));
  try {
    mkdirSync(dirname(file), { recursive: true });
    const lead = current && !current.endsWith("\n") ? "\n" : "";
    appendFileSync(file, `${lead}\n# Added by the Warden installer\n${missing.join("\n")}\n`);
    view.say(`Added ${dirs.join(" and ")} to your PATH in ~/${target.file}: ${missing.join(" ")}`);
    view.say(`Open a new terminal, or run: source ~/${target.file}`);
    view.say("(--no-path-edit prints the line and changes no file.)");
  } catch (error) {
    view.say(`Could not write ~/${target.file}: ${(error as Error).message}`);
    manual();
  }
}

/** The card at the end: where the dashboard is, what is connected, which agents have a token, and the health of all of it. True when the server must run and does not, or when setup could not check it. */
async function richSummary(opts: InteractiveOptions, rich: RichView, s: { failed: boolean; connectFailed: boolean; results: SourceResult[]; services: ServicesResult; sources: Source[];
  health: (only?: string) => Promise<Health[]>; serverExpected: boolean; serverProblem: (rows: readonly Health[]) => Promise<Health | undefined> }): Promise<boolean> {
  const config = configOrNull(opts.home);
  if (!config) { rich.outro("Setup did not finish. Fix the problem above, then run warden setup again."); return false; }
  const hasKey = envHasKey(opts.home);
  const busy = rich.busy("Checking Warden...");
  let rows: Health[] = [];
  let serverDown = false;
  let serverUnchecked = false;
  try {
    try { rows = await s.health(); }
    catch (error) {
      rows = [{ source: "doctor", status: "fail", detail: (error as Error).message, fix: "warden doctor" }];
      // One check that breaks, such as WhatsApp, says nothing about the server. Look at the server alone.
      try { rows.unshift(...(await s.health("service")).filter((r) => r.source === "warden")); } catch (serviceError) {
        // Nothing is known about the server, so a server that must run is not ready.
        if (s.serverExpected) {
          serverUnchecked = true;
          rows.unshift({ source: "warden", status: "fail", detail: `could not check the server: ${(serviceError as Error).message}`, fix: "warden doctor service" });
        }
      }
    }
    if (!serverUnchecked && rows.some((r) => r.source === "warden" && r.status === "fail")) {
      const problem = await s.serverProblem(rows);
      serverDown = problem !== undefined;
      // The server runs at the second look.
      if (!problem) rows = rows.map((r) => r.source === "warden" && r.status === "fail" ? { source: "warden", status: "ok", detail: "the server runs" } : r);
    }
  } finally { busy.stop(); }
  // Sources that the owner did not connect are a choice, not a problem. Without the services, the server is not expected to run.
  const seen = rows.filter((r) => !r.unset && r.status !== "info" && !(r.source === "warden" && (!hasKey || !s.services.installed)));
  if (!hasKey) seen.unshift({ source: "warden", status: "warn", detail: "waits for your OpenRouter API key", fix: "warden setup" });
  const dashboardOn = s.services.webRunning && config.web.service;
  const [url, ...tailnet] = dashboardUrls(config);
  const failedSources = s.results.filter((r) => r.state === "failed");
  // A source that failed in this run shows only under Failed, also when an older sign-in still works.
  const connected = connectedSources(rows, s.sources.filter((source) => !failedSources.some((r) => r.id === source.id)));
  const card: (CardRow | string | null)[] = [
    { label: "Dashboard", value: dashboardOn ? [url!, ...tailnet] : `${url} (start it with: warden web serve)`, ...(dashboardOn ? { tone: "goldLight" as const } : {}) },
    { label: "Sign in", value: "warden token show web" },
    null,
    { label: "Sources", value: connected.length ? connected.join(", ") : "none yet. Add one with: warden setup" },
    ...sourceRows(s.results, s.sources),
    { label: "Agents", value: agentNames(config).join(", ") || "none yet. Add one with: warden setup" },
    { label: "Data", value: tilde(opts.home) },
    { label: "Health", value: seen.length ? rich.healthCounts(seen) : "not checked. Run: warden doctor" },
  ];
  rich.card(s.failed || s.connectFailed || serverDown || serverUnchecked || failedSources.length ? "Setup finished with problems" : "Setup complete", card);
  const home = otherHome(opts.home);
  if (home !== undefined) {
    rich.say("");
    rich.notes(["Warden uses another data folder here, so start each warden command with that folder:"]);
    rich.copy([...(dashboardOn ? [] : ["web serve"]), "token show web", "doctor", "setup"].map((args) => wardenCommand(args, home)));
  }
  const open = seen.filter((r) => r.status !== "ok");
  if (open.length) { rich.say(""); rich.health(open); }
  rich.outro(s.failed ? "Some steps failed. Fix them, then run warden setup again. What is done stays."
    : failedSources.length || s.connectFailed ? `Not connected: ${s.results.filter((r) => r.state !== "connected").map((r) => sourceName(r.id, s.sources)).join(", ") || "the sources in --connect"}. Run warden setup to try again. What is done stays.`
    : serverDown ? "The Warden server does not run. Use the fix above, then run warden doctor."
    : serverUnchecked ? "Setup could not check the Warden server. Use the fix above, then run warden doctor."
    : !hasKey ? "Almost there. Run warden setup again to add your OpenRouter API key."
    : dashboardOn ? `Warden is ready. Open ${url}` : "Warden is ready.");
  return serverDown || serverUnchecked;
}

const SOURCE_ROW: Readonly<Record<Source["id"], RegExp>> = Object.freeze({ google: /^gmail /, granola: /^granola$/, notion: /^notion$/, whatsapp: /^whatsapp$/ });

function connectedSources(rows: readonly Health[], sources: readonly Source[]): string[] {
  return sources.filter((s) => rows.some((r) => SOURCE_ROW[s.id].test(r.source) && !r.unset && r.status !== "fail" && r.status !== "info"))
    .map((s) => sourceName(s.id, sources));
}

const sourceName = (id: Source["id"], sources: readonly Source[]): string => id === "whatsapp" ? "WhatsApp" : sources.find((s) => s.id === id)?.label ?? id;

/** The sources of this run that are not connected, each with its reason. */
function sourceRows(results: readonly SourceResult[], sources: readonly Source[]): CardRow[] {
  return ([["failed", "Failed", "fail"], ["skipped", "Skipped", "dim"]] as const).flatMap(([state, label, tone]) => {
    const value = results.filter((r) => r.state === state).map((r) => `${sourceName(r.id, sources)}: ${r.detail ?? "it did not finish"}`);
    return value.length ? [{ label, value, tone }] : [];
  });
}

function agentNames(config: Config): string[] {
  const known = knownAgents(config);
  return [...known].map((id) => AGENT_PICKS.find((p) => p.id === id)?.label ?? id);
}

/** The summary in plain lines. It names files and commands. It never prints a token. */
function plainSummary(opts: InteractiveOptions, out: (line: string) => void, s: { failed: boolean; serverDown: boolean; results: SourceResult[]; services: ServicesResult; agentId: string; macos: boolean; os: OsInfo;
  host: ServiceHost; sources: Source[] }): void {
  const command = (args: string) => wardenCommand(args, otherHome(opts.home));
  const final = configOrNull(opts.home);
  const { installed: servicesInstalled, webRunning } = s.services;
  out("");
  out(s.failed ? "Setup finished, but some steps failed. See the lines above." : s.serverDown ? "Setup finished, but the Warden server does not run."
    : servicesInstalled && !envHasKey(opts.home) && !s.host.running(paths.serviceLabel("server")) ? "Almost there. The Warden server waits for your OpenRouter API key." : "Warden is ready.");
  out("");
  const row = (label: string, value: string) => out(`  ${label.padEnd(13)} ${value}`);
  const more = (value: string) => out(`  ${"".padEnd(13)} ${value}`);
  row("Data folder", tilde(opts.home));
  if (final) {
    row("Owner", final.subject.name);
    more(`another name: ${command('setup --interactive --name "Your Name"')}`);
  }
  if (existsSync(paths.agentToken(s.agentId))) {
    row("Agent token", `saved in ${tilde(paths.agentToken(s.agentId))}`);
    // pbcopy is macOS only. On Linux the token prints only when the owner asks for it with --print.
    more(s.macos ? `copy it with: ${command(`token show ${s.agentId}`)}` : `show it with: ${command(`token show ${s.agentId} --print`)}`);
  }
  if (final && servicesInstalled && !opts.skip.has("services") && s.os.kind !== "other") {
    if (s.serverDown) {
      row("Server", "Warden server (installed, not running)");
      more(`check it with: ${command("doctor service")}`);
    } else if (s.host.running(paths.serviceLabel("server"))) row("Server", "Warden server (running)");
    else if (!envHasKey(opts.home)) row("Server", "Warden server (installed, waits for the API key)");
    else row("Server", "Warden server (installed, not running)");
  }
  if (final) {
    const [url, ...tailnet] = dashboardUrls(final);
    if (final.web.service && webRunning) row("Dashboard", `${url} (running)`);
    else if (final.web.service && servicesInstalled) row("Dashboard", `${url} (installed, not running)`);
    else row("Dashboard", url!);
    if (!final.web.service) {
      more(`start it with: ${command("web serve")}`);
      more(`run it as a service: ${command("setup --dashboard")}`);
    } else if (!webRunning && servicesInstalled) more(`check it with: ${command("doctor")}`);
    else if (!webRunning) more(`start it with: ${command("setup")}`);
    for (const other of tailnet) more(`also on your tailnet: ${other}`);
    more(`sign in with:  ${command("token show web")}`);
  }
  for (const { label, value } of sourceRows(s.results, s.sources)) for (const line of value) row(label, line);
  out("");
  out("To finish:");
  const steps: string[] = [];
  if (!envHasKey(opts.home)) steps.push(`Add your OpenRouter key with: ${command("setup")}`);
  steps.push(`Check that all is well: ${command("doctor")}`);
  if (!opts.skip.has("connect") && opts.connect === undefined) steps.push(`Connect a source when you want: ${command("setup --connect NAME")} (${s.sources.map((x) => x.id).join(", ")})`);
  if (servicesInstalled) steps.push(`Check the service: ${command("service status")}`);
  steps.forEach((step, i) => out(`  ${i + 1}. ${step}`));
}

/**
 * The data folder. Setup uses the folder from --home, WARDEN_HOME or the default without a question. It asks only when
 * that folder cannot be used. null means stop: the folder cannot be used and no other answer can come.
 */
async function pickHome(opts: InteractiveOptions, { answers, view, prompter, out }: Stage): Promise<string | null> {
  const rich = view.rich ? view as RichView : undefined;
  let candidate = resolveHomeInput("", { cwd: process.cwd(), userHome: homedir(), fallback: opts.home });
  for (;;) {
    const verdict = judgeHome(probeHome(candidate));
    const final = opts.homeFromFlag || (!prompter && answers.finished);
    if (verdict.kind === "new" || verdict.kind === "reuse") return candidate;
    if (verdict.kind === "error") { if (rich) rich.step("warn", "Setup cannot use this folder", verdict.message); else out(verdict.message); }
    else {
      if (rich) rich.step("warn", "This folder has other files", `${verdict.message} Warden adds its files beside them.`);
      else out(`Warning: ${verdict.message} Warden adds its files beside them.`);
      const use = prompter ? await prompter.confirm({ message: "Use this folder anyway?", initial: false }) : await answers.yesNo("Use this folder anyway?", false);
      if (use) return candidate;
    }
    if (final) return null;
    const answer = prompter ? await prompter.text({ message: "Data folder for Warden", empty: "stop setup" }) : await answers.ask("Data folder for Warden (press Enter to stop): ", "");
    if (!answer) return null;
    candidate = resolveHomeInput(answer, { cwd: process.cwd(), userHome: homedir(), fallback: opts.home });
  }
}
