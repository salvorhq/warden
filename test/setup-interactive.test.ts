import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInteractiveSetup, type InteractiveOptions } from "../src/setup/interactive.js";
import Database from "better-sqlite3";
import { AgentStore } from "../src/agents.js";
import { openDb } from "../src/db.js";
import { profileLineFor, profileTarget, type StepId } from "../src/setup/plan.js";

// test/setup.ts points HOME at an empty temp folder, so ~ is safe here. No test runs the services step:
// each one skips it, so no test calls launchctl or systemctl.
const SHELL_KEY = "sk-or-v1-not-real-0000-wxyz";

describe("interactive setup (redesigned flow)", () => {
  let start: string;
  let lines: string[];
  let prompts: string[];
  let savedKey: string | undefined;

  const setup = (answers: string[], more: Partial<InteractiveOptions> = {}) => {
    lines = [];
    prompts = [];
    return runInteractiveSetup({
      repo: process.cwd(), home: start, packaged: false, skip: new Set<StepId>(["services"]), defaults: false, noTailscale: true,
      system: { fullName: () => "Ann Example", username: "ann" },
      input: Readable.from(answers.map((a) => `${a}\n`)), out: (line) => lines.push(line), ...more,
    });
  };
  const text = () => lines.join("\n") + "\n" + prompts.join("");
  const config = (home = start) => parse(readFileSync(join(home, "config.yaml"), "utf8")) as { subject: { name: string }; web?: { service?: boolean } };

  beforeEach(() => {
    start = join(homedir(), ".config", "warden");
    process.env.WARDEN_HOME = start;
    savedKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    // Answers writes each question to stdout. Collect them to count the prompts.
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { prompts.push(String(chunk)); return true; });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = savedKey;
    for (const dir of [start, join(homedir(), "picked"), join(homedir(), "full")]) rmSync(dir, { recursive: true, force: true });
  });

  it("asks only for the API key on the default path", async () => {
    expect(await setup([""])).toBe(0);
    const asked = prompts.filter((p) => /\]: $|\] $|later\): $/.test(p));
    expect(asked).toEqual(["  OpenRouter API key (hidden, press Enter to add it later): "]);
    expect(lines).toContain("One quick question:");
    expect(text()).not.toMatch(/Start\?|Your name|Connect sources now|Keep Warden running/);
    expect(lines).toContain("  Owner         Ann Example");
    expect(lines).toContain('                another name: warden setup --interactive --name "Your Name"');
    expect(lines.some((l) => l.includes("Connect a source when you want: warden setup --connect NAME (google, granola, notion"))).toBe(true);
    expect(lines).toContain("[1/5] Checking Node.js... found " + process.version);
    expect(lines).toContain("[3/5] Setting up your data folder... done");
    expect(lines).toContain("[4/5] Starting the background service... skipped");
    expect(lines).toContain("[5/5] Creating an access token for Claude Code... done");
    expect(lines).toContain("Warden is ready.");
    expect(lines).toContain("  1. Add your OpenRouter key with: warden setup");
    expect(lines).toContain(process.platform === "darwin" ? "                copy it with: warden token show claude-code"
      : "                show it with: warden token show claude-code --print");
    expect(config().subject.name).toBe("Ann Example");
    expect(config().web?.service).toBe(true);
    expect(statSync(join(start, "config.yaml")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(start, ".env"))).toBe(false);
    // the token is saved, never printed.
    const token = readFileSync(join(start, "tokens", "claude-code"), "utf8").trim();
    expect(token.length).toBeGreaterThan(10);
    expect(text()).not.toContain(token);
    // the old prompts and internal lines are gone.
    expect(text()).not.toMatch(/Do it, skip it, or quit|Database ready|Service prefix|Agent ID|Show the token now|Open the dashboard/);
    expect(text()).not.toContain("\u2014");
  });

  it("falls back to the user name when the account has no full name", async () => {
    expect(await setup([""], { system: { fullName: () => null, username: "ann" } })).toBe(0);
    expect(config().subject.name).toBe("ann");
    expect(lines).toContain("  Owner         ann");
  });

  it("takes --name over the default, and --name changes the name of an existing config", async () => {
    expect(await setup([""], { name: "Jay Owner" })).toBe(0);
    expect(config().subject.name).toBe("Jay Owner");
    const db = join(start, "warden.db");
    const description = () => {
      const d = new Database(db, { readonly: true });
      try { return (d.prepare("SELECT description FROM resources WHERE key = 'person_dob'").get() as { description: string }).description; } finally { d.close(); }
    };
    expect(description()).toBe("Jay Owner's date of birth");
    expect(await setup([""], { name: "Jay Other" })).toBe(0);
    expect(config().subject.name).toBe("Jay Other");
    expect(statSync(join(start, "config.yaml")).mode & 0o777).toBe(0o600);
    expect(description()).toBe("Jay Other's date of birth");
    expect(lines.join("\n")).toContain("The owner name is now Jay Other.");
  });

  it("shows a shell key masked and saves it only after a yes", async () => {
    process.env.OPENROUTER_API_KEY = SHELL_KEY;
    expect(await setup([""])).toBe(0);
    expect(lines).toContain("  Your shell has an OpenRouter API key: ****wxyz");
    expect(prompts).toContain("  Use the key from your shell? [Y/n] ");
    expect(text()).not.toContain(SHELL_KEY);
    expect(text()).not.toContain("0-wxyz");
    expect(readFileSync(join(start, ".env"), "utf8")).toContain(`OPENROUTER_API_KEY=${JSON.stringify(SHELL_KEY)}`);
    expect(lines.join("\n")).not.toContain("Add your OpenRouter API key");
  });

  it("does not save a shell key after a no, and asks for another key", async () => {
    process.env.OPENROUTER_API_KEY = SHELL_KEY;
    expect(await setup(["n", ""])).toBe(0);
    expect(prompts).toContain("  OpenRouter API key (hidden, press Enter to add it later): ");
    expect(existsSync(join(start, ".env"))).toBe(false);
  });

  it("does not save a shell key when the input ends at the question", async () => {
    process.env.OPENROUTER_API_KEY = SHELL_KEY;
    expect(await setup([])).toBe(0);
    expect(prompts).toContain("  Use the key from your shell? [Y/n] ");
    expect(existsSync(join(start, ".env"))).toBe(false);
    expect(lines).toContain("  No answer. Not saved: give --use-shell-key to save it.");
    expect(text()).not.toContain(SHELL_KEY);
  });

  it("does not save a shell key with --defaults unless --use-shell-key", async () => {
    process.env.OPENROUTER_API_KEY = SHELL_KEY;
    expect(await setup([], { defaults: true })).toBe(0);
    expect(existsSync(join(start, ".env"))).toBe(false);
    expect(text()).toContain("Not saved: give --use-shell-key to save it.");
    expect(await setup([], { defaults: true, useShellKey: true })).toBe(0);
    expect(readFileSync(join(start, ".env"), "utf8")).toContain("OPENROUTER_API_KEY=");
    expect(text()).not.toContain(SHELL_KEY);
  });

  it("asks nothing when flags answer every question", async () => {
    const keyFile = join(mkdtempSync(join(tmpdir(), "warden-key-")), "key");
    writeFileSync(keyFile, "sk-test-not-real\n");
    expect(await setup([], { name: "Ann", agent: "codex", apiKeyFile: keyFile, connect: [] })).toBe(0);
    expect(prompts.filter((p) => p.endsWith(" "))).toEqual([]);
    expect(lines).toContain("[5/5] Creating an access token for agent \"codex\"... done");
    expect(existsSync(join(start, "tokens", "codex"))).toBe(true);
    expect(readFileSync(join(start, ".env"), "utf8")).toContain("OPENROUTER_API_KEY=\"sk-test-not-real\"");
  });

  it("--owner-approval turns chat approval off for a new agent and for an existing one, and the choice stays", async () => {
    // A new store reads the row each time, as a server does after a restart.
    const stored = (id: string) => {
      const d = openDb(join(start, "warden.db"));
      try { return new AgentStore(d, { chatByDefault: true }).get(id); } finally { d.close(); }
    };
    expect(await setup([], { defaults: true, agent: "example", ownerApproval: true })).toBe(0);
    expect(stored("example")).toMatchObject({ approval_mode: "owner", chat_approval: false });
    expect(await setup([], { defaults: true, agent: "example" })).toBe(0);
    expect(stored("example")).toMatchObject({ approval_mode: "owner", chat_approval: false });
    expect(await setup([], { defaults: true, agent: "other" })).toBe(0);
    expect(stored("other")).toMatchObject({ approval_mode: "client", chat_approval: true });
    expect(await setup([], { defaults: true, agent: "other", ownerApproval: true })).toBe(0);
    expect(stored("other")).toMatchObject({ approval_mode: "owner", chat_approval: false });
  });

  it("after install.sh, skips the overview and steps 1 and 2, and adds PATH without a question", async () => {
    expect(await setup([""], { afterInstall: true, profileLines: ['export PATH="/x/bin:$PATH"'] })).toBe(0);
    expect(lines.join("\n")).not.toMatch(/\[1\/5\]|\[2\/5\]|Warden setup/);
    expect(text()).not.toMatch(/to your PATH in .*\? \[Y\/n\]/);
    const target = profileTarget(process.env.SHELL);
    const profileFile = target?.file;
    if (target && profileFile) {
      expect(lines).toContain(`  Added /x/bin to your PATH in ~/${profileFile}: ${profileLineFor('export PATH="/x/bin:$PATH"', target.shell)}`);
      expect(lines).toContain(`  Open a new terminal, or run: source ~/${profileFile}`);
      const body = readFileSync(join(homedir(), profileFile), "utf8");
      expect(body).toMatch(/export PATH="\/x\/bin:\$PATH"|fish_add_path \/x\/bin/);
      // a second run does not add the line again.
      expect(await setup([""], { afterInstall: true, profileLines: ['export PATH="/x/bin:$PATH"'] })).toBe(0);
      expect(readFileSync(join(homedir(), profileFile), "utf8")).toBe(body);
      expect(lines).toContain(`  Your PATH is already set in ~/${profileFile}.`);
      rmSync(join(homedir(), profileFile));
    } else {
      expect(lines).toContain('  Add this to your shell profile: export PATH="/x/bin:$PATH"');
    }
  });

  it("with --no-path-edit, prints the PATH line and changes no profile file", async () => {
    const saved = process.env.SHELL;
    process.env.SHELL = "/bin/zsh";
    try {
      expect(await setup([""], { afterInstall: true, noPathEdit: true, profileLines: ['export PATH="/y/bin:$PATH"'] })).toBe(0);
      expect(lines).toContain('  Add this to your shell profile: export PATH="/y/bin:$PATH"');
      expect(existsSync(join(homedir(), ".zshrc"))).toBe(false);
    } finally { process.env.SHELL = saved; }
  });

  it("prints the PATH line for a shell it does not know", async () => {
    const saved = process.env.SHELL;
    process.env.SHELL = "/bin/tcsh";
    try {
      expect(await setup([""], { afterInstall: true, profileLines: ['export PATH="/z/bin:$PATH"'] })).toBe(0);
      expect(lines).toContain('  Add this to your shell profile: export PATH="/z/bin:$PATH"');
    } finally { process.env.SHELL = saved; }
  });

  it("keeps config, token and key on a second run, and asks nothing", async () => {
    const keyFile = join(mkdtempSync(join(tmpdir(), "warden-key-")), "key");
    writeFileSync(keyFile, "sk-test-not-real\n");
    expect(await setup([], { apiKeyFile: keyFile })).toBe(0);
    const before = ["config.yaml", ".env", join("tokens", "claude-code")].map((f) => readFileSync(join(start, f), "utf8"));
    expect(await setup([])).toBe(0);
    expect(prompts.filter((p) => p.endsWith(" "))).toEqual([]);
    expect(lines).toContain("[3/5] Setting up your data folder... already done");
    expect(lines).toContain("[5/5] Creating an access token for Claude Code... already done");
    expect(["config.yaml", ".env", join("tokens", "claude-code")].map((f) => readFileSync(join(start, f), "utf8"))).toEqual(before);
  });

  it("keeps web.service of an existing config, and turns it on with --dashboard", async () => {
    expect(await setup([""], { dashboard: false })).toBe(0);
    expect(config().web?.service).toBeUndefined();
    expect(lines).toContain("                run it as a service: warden setup --dashboard");
    expect(await setup([""])).toBe(0);
    expect(config().web?.service).toBeUndefined();
    expect(await setup([""], { dashboard: true })).toBe(0);
    expect(config().web?.service).toBe(true);
    expect(config().subject.name).toBe("Ann Example");
  });

  it("shows the dashboard address on 127.0.0.1", async () => {
    expect(await setup([""])).toBe(0);
    const row = lines.find((l) => l.startsWith("  Dashboard"));
    expect(row).toMatch(/^ {2}Dashboard {5}http:\/\/127\.0\.0\.1:7420\//);
  });

  it("reports an unknown source in --connect", async () => {
    expect(await setup([""], { connect: ["slack"] })).toBe(1);
    expect(lines.join("\n")).toContain("Unknown source in --connect.");
  });

  it("asks about a folder with other files, then takes another folder and prints the profile line", async () => {
    start = join(homedir(), "full");
    mkdirSync(start, { recursive: true });
    writeFileSync(join(start, "notes.txt"), "mine");
    expect(await setup(["n", "~/picked", ""])).toBe(0);
    expect(lines.join("\n")).toContain("is not empty (1 item) and holds no Warden config.");
    expect(existsSync(join(start, "config.yaml"))).toBe(false);
    const picked = join(homedir(), "picked");
    expect(process.env.WARDEN_HOME).toBe(picked);
    expect(existsSync(join(picked, "config.yaml"))).toBe(true);
    expect(lines).toContain(`  Add this to your shell profile: export WARDEN_HOME="${picked}"`);
  });

  it("with --home, stops on a file without a question", async () => {
    const file = join(homedir(), "picked");
    writeFileSync(file, "not a folder");
    start = file;
    expect(await setup([], { homeFromFlag: true })).toBe(1);
    expect(lines.join("\n")).toContain(`${file} is a file, not a folder.`);
    expect(lines).toContain("Setup stopped. Choose another data folder and run warden setup again.");
  });
});
