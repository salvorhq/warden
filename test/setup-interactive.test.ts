import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInteractiveSetup, type InteractiveOptions } from "../src/setup/interactive.js";
import { profileTarget, type StepId } from "../src/setup/plan.js";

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

  it("runs the default path with Enter only: Start, name, key, connect", async () => {
    expect(await setup(["", "", "", ""])).toBe(0);
    const asked = prompts.filter((p) => /\]: $|\] $|later\): $/.test(p));
    expect(asked).toEqual([
      "Start? [Y/n] ",
      "  Your name (the person Warden protects) [Ann Example]: ",
      "  OpenRouter API key (hidden, press Enter to add it later): ",
      "Connect sources now? [y/N] ",
    ]);
    expect(lines).toContain("Two quick questions:");
    expect(lines).toContain("[1/5] Checking Node.js... found " + process.version);
    expect(lines).toContain("[3/5] Setting up your data folder... done");
    expect(lines).toContain("[4/5] Starting the background service... skipped");
    expect(lines).toContain("[5/5] Creating an access token for Claude Code... done");
    expect(lines).toContain("Warden is ready.");
    expect(lines).toContain("  1. Add your OpenRouter key with: warden setup");
    expect(lines).toContain("                copy it with: warden token show claude-code");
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
    expect(await setup(["", "", "", ""], { system: { fullName: () => null, username: "ann" } })).toBe(0);
    expect(prompts).toContain("  Your name (the person Warden protects) [ann]: ");
    expect(config().subject.name).toBe("ann");
  });

  it("takes a typed name over the default", async () => {
    expect(await setup(["", "Jay Owner", "", ""])).toBe(0);
    expect(config().subject.name).toBe("Jay Owner");
  });

  it("shows a shell key masked and saves it only after a yes", async () => {
    process.env.OPENROUTER_API_KEY = SHELL_KEY;
    expect(await setup(["", "", "", ""])).toBe(0);
    expect(lines).toContain("  Your shell has an OpenRouter API key: ****wxyz");
    expect(prompts).toContain("  Use the key from your shell? [Y/n] ");
    expect(text()).not.toContain(SHELL_KEY);
    expect(text()).not.toContain("0-wxyz");
    expect(readFileSync(join(start, ".env"), "utf8")).toContain(`OPENROUTER_API_KEY=${JSON.stringify(SHELL_KEY)}`);
    expect(lines.join("\n")).not.toContain("Add your OpenRouter API key");
  });

  it("does not save a shell key after a no, and asks for another key", async () => {
    process.env.OPENROUTER_API_KEY = SHELL_KEY;
    expect(await setup(["", "", "n", "", ""])).toBe(0);
    expect(prompts).toContain("  OpenRouter API key (hidden, press Enter to add it later): ");
    expect(existsSync(join(start, ".env"))).toBe(false);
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

  it("asks nothing but Start when flags answer every question", async () => {
    const keyFile = join(mkdtempSync(join(tmpdir(), "warden-key-")), "key");
    writeFileSync(keyFile, "sk-test-not-real\n");
    expect(await setup([""], { name: "Ann", agent: "codex", apiKeyFile: keyFile, connect: [] })).toBe(0);
    expect(prompts.filter((p) => p.endsWith(" "))).toEqual(["Start? [Y/n] "]);
    expect(lines).toContain("[5/5] Creating an access token for agent \"codex\"... done");
    expect(existsSync(join(start, "tokens", "codex"))).toBe(true);
    expect(readFileSync(join(start, ".env"), "utf8")).toContain("OPENROUTER_API_KEY=\"sk-test-not-real\"");
  });

  it("after install.sh, skips the overview and steps 1 and 2", async () => {
    expect(await setup(["", "", ""], { afterInstall: true, profileLines: ['export PATH="/x/bin:$PATH"'] })).toBe(0);
    expect(prompts).not.toContain("Start? [Y/n] ");
    expect(lines.join("\n")).not.toMatch(/\[1\/5\]|\[2\/5\]|Warden setup/);
    const profileFile = profileTarget(process.env.SHELL)?.file;
    if (profileFile) {
      expect(text()).toContain(`Add /x/bin to your PATH in ~/${profileFile}? [Y/n]`);
      expect(readFileSync(join(homedir(), profileFile), "utf8")).toContain('export PATH="/x/bin:$PATH"');
    } else {
      expect(lines).toContain('  Add this to your shell profile: export PATH="/x/bin:$PATH"');
    }
  });

  it("stops and changes nothing when the answer to Start is no", async () => {
    expect(await setup(["n"])).toBe(0);
    expect(lines).toContain("Nothing was changed.");
    expect(existsSync(start)).toBe(false);
  });

  it("keeps config, token and key on a second run, and asks only Start and connect", async () => {
    const keyFile = join(mkdtempSync(join(tmpdir(), "warden-key-")), "key");
    writeFileSync(keyFile, "sk-test-not-real\n");
    expect(await setup(["", "", ""], { apiKeyFile: keyFile })).toBe(0);
    const before = ["config.yaml", ".env", join("tokens", "claude-code")].map((f) => readFileSync(join(start, f), "utf8"));
    expect(await setup(["", ""])).toBe(0);
    expect(prompts.filter((p) => p.endsWith(" "))).toEqual(["Start? [Y/n] ", "Connect sources now? [y/N] "]);
    expect(lines).toContain("[3/5] Setting up your data folder... already done");
    expect(lines).toContain("[5/5] Creating an access token for Claude Code... already done");
    expect(["config.yaml", ".env", join("tokens", "claude-code")].map((f) => readFileSync(join(start, f), "utf8"))).toEqual(before);
  });

  it("keeps web.service of an existing config, and turns it on with --dashboard", async () => {
    expect(await setup(["", "", "", ""], { dashboard: false })).toBe(0);
    expect(config().web?.service).toBeUndefined();
    expect(lines).toContain("                run it as a service: warden setup --dashboard");
    expect(await setup(["", "", ""])).toBe(0);
    expect(config().web?.service).toBeUndefined();
    expect(await setup(["", "", ""], { dashboard: true })).toBe(0);
    expect(config().web?.service).toBe(true);
    expect(config().subject.name).toBe("Ann Example");
  });

  it("shows the dashboard address on 127.0.0.1", async () => {
    expect(await setup(["", "", "", ""])).toBe(0);
    const row = lines.find((l) => l.startsWith("  Dashboard"));
    expect(row).toMatch(/^ {2}Dashboard {5}http:\/\/127\.0\.0\.1:7420\//);
  });

  it("lists the sources after a yes, and accepts none", async () => {
    expect(await setup(["", "", "", "y", "9", ""])).toBe(0);
    expect(lines).toContain("  1  Google");
    expect(lines).toContain("  Type numbers from the list, such as 1 3.");
  });

  it("reports an unknown source in --connect", async () => {
    expect(await setup(["", "", ""], { connect: ["slack"] })).toBe(1);
    expect(lines.join("\n")).toContain("Unknown source in --connect.");
  });

  it("asks about a folder with other files, then takes another folder and prints the profile line", async () => {
    start = join(homedir(), "full");
    mkdirSync(start, { recursive: true });
    writeFileSync(join(start, "notes.txt"), "mine");
    expect(await setup(["", "n", "~/picked", "", "", ""])).toBe(0);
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
    expect(await setup([""], { homeFromFlag: true })).toBe(1);
    expect(lines.join("\n")).toContain(`${file} is a file, not a folder.`);
    expect(lines).toContain("Setup stopped. Choose another data folder and run warden setup again.");
  });
});
