import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { parseEnv } from "node:util";
import { AgentStore } from "../agents.js";
import { runCli } from "../cli.js";
import { loadConfig, loadEnv, type Config } from "../config.js";
import { openDb } from "../db.js";
import { protectMemoryKey } from "../memory/hmac-key.js";
import { EmailAccountStore } from "../messages/email/accounts.js";
import { stableNodePath } from "../node-path.js";
import { privateWrite } from "../token-files.js";
import { probeHome } from "./home.js";
import { initHome } from "./init.js";
import { paths } from "./paths.js";
import { defaultChoice, detectOs, judgeHome, MIN_NODE_MAJOR, nodeMajor, parseChoice, parseYesNo, resolveHomeInput, shellExportLine, STEPS,
  type Choice, type OsInfo, type StepId } from "./plan.js";
import { installLaunchdService, installSystemdService, launchdOwnership, systemdOwnership, type Ownership, type ServiceSpec } from "./services.js";

export interface InteractiveOptions {
  /** The package or checkout folder that holds dist/ and scripts/. */
  repo: string;
  /** The Warden runtime home (WARDEN_HOME). Step 2 can change it; the later steps use the new one. */
  home: string;
  /** True when --home gave the folder. Step 2 then checks it and asks nothing. */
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
  /** A checkout has no npm bin folder, so step 2 also writes the warden command, which pins this data folder. Unset for an npm install. */
  installCommand?: (home: string) => void;
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  out?: (line: string) => void;
}

type Status = "done" | "skipped" | "unchanged" | "failed";
interface StepResult { status: Status; note?: string }
interface StepState { lines: string[]; complete: boolean }

/**
 * Reads one answer per question. An async iterator keeps lines that arrive early, so answers piped on stdin
 * all reach their question. At the end of input every question takes its default.
 */
class Answers {
  private lines?: AsyncIterator<string>;
  private ended = false;
  /** True when no more answers can come: --defaults, or the end of the input. */
  get finished(): boolean { return this.defaults || this.ended; }
  constructor(private readonly input: NodeJS.ReadableStream & { isTTY?: boolean }, private readonly defaults: boolean, private readonly out: (s: string) => void) {}

  async ask(question: string, fallback = "", secret = false): Promise<string> {
    if (this.defaults || this.ended) {
      this.out(`${question}${fallback && !secret ? fallback : ""}`);
      return fallback;
    }
    process.stdout.write(question);
    this.lines ??= createInterface({ input: this.input, terminal: false })[Symbol.asyncIterator]();
    const hide = secret && this.input.isTTY;
    if (hide) execFileSync("stty", ["-echo"], { stdio: "inherit" });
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

  async choice(fallback: Choice): Promise<Choice> {
    const hint = { do: "D/s/q", skip: "d/S/q" }[fallback === "quit" ? "skip" : fallback];
    for (;;) {
      const answer = await this.ask(`  Do it, skip it, or quit? [${hint}] `, "");
      const parsed = parseChoice(answer, fallback);
      if (parsed) return parsed;
      this.out("  Answer d (do), s (skip) or q (quit).");
    }
  }

  async yesNo(question: string, fallback: boolean): Promise<boolean> {
    for (;;) {
      const parsed = parseYesNo(await this.ask(`${question} [${fallback ? "Y/n" : "y/N"}] `, ""), fallback);
      if (parsed !== null) return parsed;
      this.out("  Answer y or n.");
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

interface PlannedService { spec: ServiceSpec; owner: Ownership }

function plannedServices(opts: InteractiveOptions, os: OsInfo, config: Config): PlannedService[] {
  const node = stableNodePath();
  const cli = paths.cli();
  const base = { home: opts.home, prefix: process.env.WARDEN_SERVICE_PREFIX?.trim() || "", cwd: paths.packageRoot(), keepAlive: true };
  const specs: ServiceSpec[] = [];
  const reader = paths.reader();
  if (os.kind === "macos" && existsSync(reader)) {
    specs.push({ ...base, label: paths.serviceLabel("whatsapp"), args: [reader, "--db", paths.whatsappDb(config), "--socket", paths.whatsappSocket(config)] });
  }
  specs.push({ ...base, label: paths.serviceLabel("server"), args: [node, cli, "service", "serve"] });
  if (config.web.service) specs.push({ ...base, label: paths.serviceLabel("web"), args: [node, cli, "web", "serve"] });
  const owner = (label: string) => os.kind === "macos" ? launchdOwnership(label, opts.home) : systemdOwnership(label, opts.home);
  return specs.map((spec) => ({ spec, owner: owner(spec.label) }));
}

function dashboardUrls(config: Config): string[] {
  const hosts = config.web.hosts ?? ["127.0.0.1", ...config.bind.filter((h) => h.startsWith("100."))];
  return [...new Set(hosts)].map((h) => `http://${h.includes(":") ? `[${h}]` : h}:${config.web.port}/`);
}

export async function runInteractiveSetup(opts: InteractiveOptions): Promise<number> {
  const out = opts.out ?? ((line: string) => console.log(line));
  const answers = new Answers(opts.input ?? process.stdin, opts.defaults, out);
  const os = detectOs(process.platform, process.platform === "linux" && existsSync("/etc/os-release") ? readFileSync("/etc/os-release", "utf8") : "");
  const io = { out, err: (s: string) => console.error(s), prompt: (q: string) => answers.ask(q) };
  const results = new Map<StepId, StepResult>();

  out("Warden setup");
  out(`Data folder: ${opts.home}`);
  if (process.env.WARDEN_SERVICE_PREFIX?.trim()) out(`Service prefix: ${process.env.WARDEN_SERVICE_PREFIX.trim()}`);
  out(`Every step can be skipped now and run later with warden setup. Existing config, tokens and data stay as they are.`);

  const states: Record<StepId, () => StepState> = {
    node: () => {
      const major = nodeMajor(process.version);
      const stable = stableNodePath();
      return {
        complete: major >= MIN_NODE_MAJOR,
        lines: [
          `Node ${process.version} at ${process.execPath}`,
          ...(stable !== process.execPath ? [`Services use the stable path ${stable}`] : []),
          major >= MIN_NODE_MAJOR ? "This version is supported." : `This version is older than ${MIN_NODE_MAJOR}. Warden needs Node ${MIN_NODE_MAJOR} or later.`,
        ],
      };
    },
    home: () => {
      const config = existsSync(paths.config(opts.home));
      const db = config ? existsSync(paths.db(configOrNull(opts.home)!)) : existsSync(paths.defaultDb(opts.home));
      const key = envHasKey(opts.home);
      return {
        complete: existsSync(opts.home) && config && db && key,
        lines: [
          `Folder ${opts.home}: ${existsSync(opts.home) ? "exists" : "missing"}`,
          `Config: ${config ? "present" : "missing"}`,
          `Database: ${db ? "present" : "missing"}`,
          `OpenRouter API key in .env: ${key ? "set" : "missing"}`,
        ],
      };
    },
    services: () => {
      const config = configOrNull(opts.home);
      if (os.kind === "other") return { complete: true, lines: [`Background services are not available on ${process.platform}.`] };
      if (!config) return { complete: false, lines: ["Create the config first (step 2)."] };
      const planned = plannedServices(opts, os, config);
      const lines = [os.kind === "macos" ? "Service manager: launchd (macOS)" : "Service manager: systemd user units (Linux, UNTESTED)"];
      for (const { spec, owner } of planned) lines.push(`${spec.label}: ${{ free: "not installed", ours: "installed for this data folder", other: "owned by another install" }[owner]}`);
      if (os.kind === "macos" && !existsSync(paths.reader())) lines.push("WhatsApp reader: not built (optional)");
      return { complete: planned.every((p) => p.owner !== "free"), lines };
    },
    connect: () => {
      const config = configOrNull(opts.home);
      if (!config) return { complete: false, lines: ["Create the config first (step 2)."] };
      let google = 0;
      if (existsSync(paths.db(config))) {
        const db = openDb(paths.db(config));
        try { google = new EmailAccountStore(db).list().length; } finally { db.close(); }
      }
      const granola = existsSync(paths.granolaCredentials());
      const notion = existsSync(paths.notionCredentials());
      const lines = [`Google accounts: ${google}`, `Granola: ${granola ? "connected" : "not connected"}`, `Notion: ${notion ? "connected" : "not connected"}`];
      if (os.kind === "macos") lines.push(`WhatsApp reader: ${existsSync(paths.reader()) ? "built" : "not built"}`);
      return { complete: google > 0 || granola || notion, lines };
    },
    agent: () => {
      const config = configOrNull(opts.home);
      if (!config || !existsSync(paths.db(config))) return { complete: false, lines: ["Create the config and database first (step 2)."] };
      const id = opts.agent ?? "claude-code";
      const db = openDb(paths.db(config));
      let exists = false;
      try { exists = Boolean(new AgentStore(db).get(id)); } finally { db.close(); }
      const file = existsSync(paths.agentToken(id));
      return { complete: exists, lines: [`Agent ${id}: ${exists ? "exists" : "missing"}`, `Token file ${paths.agentToken(id)}: ${file ? "present" : "missing"}`] };
    },
    dashboard: () => {
      const config = configOrNull(opts.home);
      if (!config) return { complete: false, lines: ["Create the config first (step 2)."] };
      return {
        complete: false,
        lines: [
          `Address: ${dashboardUrls(config).join("  ")}`,
          `Runs as a service: ${config.web.service ? "yes" : "no (start it with warden web serve)"}`,
          `Web token: ${existsSync(paths.webToken()) ? "created" : "created on first start"}. Show it with warden token show web.`,
        ],
      };
    },
  };

  const actions: Record<StepId, () => Promise<StepResult>> = {
    node: async () => {
      if (nodeMajor(process.version) >= MIN_NODE_MAJOR) return { status: "unchanged", note: `Node ${process.version}` };
      out(`  Install Node ${MIN_NODE_MAJOR}. On macOS with Homebrew: brew install node@${MIN_NODE_MAJOR}. Then run warden setup again.`);
      return { status: "failed", note: `Node ${process.version} is too old` };
    },
    home: async () => {
      mkdirSync(opts.home, { recursive: true, mode: 0o700 });
      chmodSync(opts.home, 0o700);
      let changed = false;
      let config = configOrNull(opts.home);
      if (!config) {
        const name = opts.name ?? await answers.ask("  Owner name (the person Warden protects): ");
        if (!name) return { status: "skipped", note: "no owner name given" };
        initHome({ name, aliases: opts.aliases, noTailscale: opts.noTailscale, port: opts.port }, io);
        changed = true;
        config = configOrNull(opts.home)!;
      } else if (!existsSync(paths.db(config))) {
        // initHome keeps an existing config and creates the database.
        initHome({ name: config.subject.name }, io);
        changed = true;
      }
      if (!envHasKey(opts.home)) {
        if (opts.apiKeyFile) {
          saveApiKey(opts.home, readFileSync(opts.apiKeyFile, "utf8").trim());
          changed = true;
        } else if (process.env.OPENROUTER_API_KEY && await answers.yesNo("  Save OPENROUTER_API_KEY from your environment to .env?", true)) {
          saveApiKey(opts.home, process.env.OPENROUTER_API_KEY);
          changed = true;
        } else {
          const key = await answers.ask("  OpenRouter API key (hidden, empty to skip): ", "", true);
          if (key) { saveApiKey(opts.home, key); changed = true; }
          else out(`  No API key saved. The server needs one. Run warden setup again, or add OPENROUTER_API_KEY to ${paths.env(opts.home)}.`);
        }
      }
      if (opts.installCommand) {
        try { opts.installCommand(opts.home); } catch (error) { out(`  ${(error as Error).message}`); }
      }
      // keep the memory HMAC key out of Time Machine. A key that does not exist yet gets it on creation.
      if (protectMemoryKey(paths.memoryKey(opts.home))) out(`  Excluded ${paths.memoryKey(opts.home)} from Time Machine.`);
      return { status: changed ? "done" : "unchanged" };
    },
    services: async () => {
      if (os.kind === "other") return { status: "skipped", note: "no service manager" };
      const config = configOrNull(opts.home);
      if (!config) return { status: "skipped", note: "no config yet" };
      if (!envHasKey(opts.home)) out("  Warning: the API key is missing. The server service starts, then stops until you add the key.");
      if (os.kind === "macos" && !existsSync(paths.reader())) {
        if (!hasCommand("cargo")) {
          out("  The WhatsApp reader is optional and needs Rust (cargo) to build. Rust is not installed, so setup skips it.");
          out("  To add it later: install Rust from https://rustup.rs, then run warden setup again.");
        } else if (await answers.yesNo("  Build the WhatsApp reader now? It takes a few minutes.", false)) {
          const built = spawnSync(process.execPath, [paths.script("build-reader.mjs")], { stdio: "inherit", env: process.env });
          if (built.status !== 0) out("  The reader build failed. The other services continue.");
        }
      }
      if (os.kind === "linux") out("  Linux support is UNTESTED. Check the units with systemctl --user status after setup.");
      let failed = 0;
      let changed = 0;
      for (const { spec, owner } of plannedServices(opts, os, config)) {
        if (owner === "other") { out(`  ${spec.label} belongs to another Warden install. Not changed. Set WARDEN_SERVICE_PREFIX for a second install.`); failed++; continue; }
        try {
          if (os.kind === "macos") await installLaunchdService(spec); else installSystemdService(spec);
          out(`  Installed ${spec.label}`);
          changed++;
        } catch (error) { out(`  ${(error as Error).message}`); failed++; }
      }
      if (os.kind === "macos" && existsSync(paths.reader())) out(`  Give Full Disk Access to ${paths.reader()}, then run warden whatsapp check.`);
      return failed ? { status: "failed", note: `${failed} service(s) not installed` } : { status: changed ? "done" : "unchanged" };
    },
    connect: async () => {
      if (!configOrNull(opts.home)) return { status: "skipped", note: "no config yet" };
      loadEnv(opts.home);
      const sources = ["google", "granola", "notion", ...(os.kind === "macos" ? ["whatsapp"] : [])];
      const connected: string[] = [];
      for (;;) {
        const pick = (await answers.ask(`  Connect which source? ${sources.join(", ")}, or done [done]: `, "done")).toLowerCase();
        if (pick === "done" || pick === "") break;
        if (!sources.includes(pick)) { out(`  Choose one of: ${sources.join(", ")}, done.`); continue; }
        let argv: string[] = pick === "whatsapp" ? ["whatsapp", "check"] : [pick, "connect"];
        if (pick === "google") {
          const address = await answers.ask("  Google address: ");
          if (!address) continue;
          const id = await answers.ask(`  Account ID [${address.split("@")[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 32)}]: `,
            address.split("@")[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 32));
          argv = ["google", "connect", address, "--id", id];
        }
        try {
          const code = await runCli(argv, io);
          if (code === 0 && pick !== "whatsapp") connected.push(pick);
        } catch (error) { out(`  ${(error as Error).message}`); }
      }
      return { status: connected.length ? "done" : "unchanged", ...(connected.length ? { note: connected.join(", ") } : {}) };
    },
    agent: async () => {
      const config = configOrNull(opts.home);
      if (!config || !existsSync(paths.db(config))) return { status: "skipped", note: "no database yet" };
      const id = opts.agent ?? await answers.ask("  Agent ID [claude-code]: ", "claude-code");
      const db = openDb(paths.db(config));
      let created = false;
      try {
        const agents = new AgentStore(db);
        if (agents.get(id)) out(`  Agent ${id} exists. Its token stays as it is.`);
        else {
          db.transaction(() => {
            const path = paths.agentToken(id);
            if (existsSync(path)) throw new Error("A saved token file already exists for this ID.");
            privateWrite(path, agents.add(id, { approvalMode: "client" }).token + "\n");
            out(`  Agent token saved to ${path}`);
          }).immediate();
          created = true;
        }
      } finally { db.close(); }
      if (existsSync(paths.agentToken(id)) && await answers.yesNo("  Show the token now?", false)) out(readFileSync(paths.agentToken(id), "utf8").trim());
      return { status: created ? "done" : "unchanged", note: id };
    },
    dashboard: async () => {
      const config = configOrNull(opts.home);
      if (!config) return { status: "skipped", note: "no config yet" };
      const [url] = dashboardUrls(config);
      out(`  Dashboard: ${url}`);
      out("  Sign in with the web token. Show it with: warden token show web");
      if (!config.web.service) out("  The dashboard does not run as a service. Start it with: warden web serve");
      if (await answers.yesNo("  Open the dashboard in the browser?", false)) {
        spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [url!], { stdio: "ignore" });
      }
      return { status: "unchanged" };
    },
  };

  /**
   * Step 2 starts with the data folder. The answer (or --home) becomes WARDEN_HOME for the rest of setup: the services,
   * the token files and the summary. null means stop: the folder cannot be used and no other answer can come.
   */
  const pickHome = async (): Promise<string | null> => {
    const fallback = opts.home;
    for (;;) {
      const answer = opts.homeFromFlag ? fallback : await answers.ask(`  Data folder [${fallback}]: `, "");
      const home = resolveHomeInput(answer, { cwd: process.cwd(), userHome: homedir(), fallback });
      const verdict = judgeHome(probeHome(home));
      const final = opts.homeFromFlag || answers.finished;
      if (verdict.kind === "error") {
        out(`  ${verdict.message}`);
        if (final) return null;
        continue;
      }
      if (verdict.kind === "confirm") {
        out(`  Warning: ${verdict.message} Warden adds its files beside them.`);
        if (await answers.yesNo("  Use this folder anyway?", false)) return home;
        if (final) return null;
        continue;
      }
      if (verdict.kind === "reuse") out(`  ${home} already holds a Warden install. Setup uses it and does not change its config.`);
      return home;
    }
  };

  for (const [index, step] of STEPS.entries()) {
    out("");
    out(`Step ${index + 1} of ${STEPS.length}: ${step.title}`);
    if (step.id === "home" && (!opts.skip.has("home") || opts.homeFromFlag)) {
      const home = await pickHome();
      if (home === null) {
        out("  Setup stopped. Choose another data folder and run warden setup again.");
        results.set(step.id, { status: "failed", note: "no usable data folder" });
        break;
      }
      opts.home = home;
      process.env.WARDEN_HOME = home;
      out(`  Data folder: ${home}`);
      if (home !== paths.defaultHome()) {
        out("  This is not the default folder. Add this line to your shell profile (such as ~/.zshrc), so warden finds it:");
        out(`    ${shellExportLine(home)}`);
        out(`  The services already carry WARDEN_HOME${opts.installCommand ? ", and so does the warden command that setup writes" : ""}.`);
      }
    }
    let state: StepState;
    try { state = states[step.id](); } catch (error) { state = { complete: false, lines: [`State unknown: ${(error as Error).message}`] }; }
    for (const line of state.lines) out(`  ${line}`);
    if (opts.skip.has(step.id)) { out("  Skipped (--skip)."); results.set(step.id, { status: "skipped", note: "--skip" }); continue; }
    const choice = await answers.choice(defaultChoice(state.complete));
    if (choice === "quit") { out("  Setup stopped. Run warden setup again to continue."); break; }
    if (choice === "skip") { results.set(step.id, { status: "skipped" }); continue; }
    try { results.set(step.id, await actions[step.id]()); }
    catch (error) { out(`  ${(error as Error).message}`); results.set(step.id, { status: "failed", note: (error as Error).message }); }
  }

  out("");
  out("Summary");
  for (const step of STEPS) {
    const result = results.get(step.id);
    out(`  ${step.title}: ${result ? result.status + (result.note ? ` (${result.note})` : "") : "not reached"}`);
  }
  out(`  Data folder: ${opts.home}`);
  out("Next: run warden doctor to check each source.");
  return [...results.values()].some((r) => r.status === "failed") ? 1 : 0;
}
