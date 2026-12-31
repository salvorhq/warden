import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentStore } from "../src/agents.js";
import { openDb } from "../src/db.js";
import { skipNumberNote } from "../src/setup/plan.js";

// Build once into a temporary package. With dist/cli.js and no src/, setup skips the checkout build.
// The stale dist/ tests below use their own checkout and package.
let pkg: string;
beforeAll(() => {
  pkg = mkdtempSync(join(tmpdir(), "warden-setup-package-"));
  mkdirSync(join(pkg, "scripts"));
  copyFileSync("scripts/setup.mjs", join(pkg, "scripts/setup.mjs"));
  copyFileSync("package.json", join(pkg, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(pkg, "node_modules"), "dir");
  execFileSync("npm", ["run", "build", "--", "--outDir", join(pkg, "dist")], { stdio: "inherit" });
}, 60_000);
afterAll(() => rmSync(pkg, { recursive: true, force: true }));

// The scripted setup (scripts/setup.mjs) in a temp data folder. --no-service keeps launchd and systemd untouched.
const SHELL_KEY = "sk-or-v1-not-real-0000-wxyz";
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "warden-scripted-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function run(args: string[], env: Record<string, string> = {}) {
  const base: NodeJS.ProcessEnv = { ...process.env, WARDEN_HOME: home, WARDEN_SERVICE_PREFIX: "test.warden-scripted" };
  delete base.OPENROUTER_API_KEY;
  const r = spawnSync(process.execPath, ["scripts/setup.mjs", "--no-interactive", "--no-service", "--no-install", "--name", "Ann Example", "--no-tailscale", "--bin-dir", join(home, "bin"), ...args], {
    cwd: pkg, env: { ...base, ...env }, encoding: "utf8", input: "",
  });
  return { status: r.status, out: r.stdout + r.stderr };
}
const envFile = () => existsSync(join(home, ".env")) ? readFileSync(join(home, ".env"), "utf8") : "";

describe("scripted setup and a shell OPENROUTER_API_KEY", () => {
  it("does not save a shell key without --api-key-from-env, and says so", () => {
    const r = run([], { OPENROUTER_API_KEY: SHELL_KEY });
    expect(envFile()).not.toContain("OPENROUTER_API_KEY");
    expect(r.out).toContain("Your shell has an OpenRouter API key (****wxyz). It was not saved.");
    expect(r.out).toContain("--api-key-from-env");
    expect(r.out).not.toContain(SHELL_KEY);
  });
  it("saves a shell key with --api-key-from-env and says so, masked", () => {
    const r = run(["--api-key-from-env"], { OPENROUTER_API_KEY: SHELL_KEY });
    expect(envFile()).toContain(`OPENROUTER_API_KEY=${JSON.stringify(SHELL_KEY)}`);
    expect(r.out).toContain("Saved OPENROUTER_API_KEY from the shell (****wxyz).");
    expect(r.out).not.toContain(SHELL_KEY);
  });
  it("saves a shell key with --use-shell-key too", () => {
    run(["--use-shell-key"], { OPENROUTER_API_KEY: SHELL_KEY });
    expect(envFile()).toContain("OPENROUTER_API_KEY=");
  });
});

describe("explicit flags in combination", () => {
  // Fake service managers: a broken flag rule fails the test and never reaches launchd or systemd.
  function guarded(args: string[]) {
    const bin = join(home, "fake-bin");
    const calls = join(home, "calls");
    mkdirSync(bin);
    for (const name of ["launchctl", "systemctl", "loginctl"]) writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\nexit 1\n`, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, WARDEN_HOME: join(home, "data"), WARDEN_SERVICE_PREFIX: "test.warden-scripted", PATH: `${bin}:${process.env.PATH}` };
    delete env.OPENROUTER_API_KEY;
    const r = spawnSync(process.execPath, ["scripts/setup.mjs", "--no-install", "--no-tailscale", "--bin-dir", join(home, "bin"), ...args], { cwd: pkg, env, encoding: "utf8", input: "" });
    return { status: r.status, out: r.stdout + r.stderr, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
  }
  it("--no-service installs no service with --defaults and --no-dashboard", () => {
    const r = guarded(["--no-service", "--defaults", "--no-dashboard"]);
    expect(r.out).toMatch(/\[4\/5\].*skipped/);
    expect(r.calls).not.toMatch(/bootstrap|enable|start/);
    expect(existsSync(join(home, "Library", "LaunchAgents"))).toBe(false);
    expect(r.status).toBe(0);
  });
  it("--non-interactive stays scripted with --connect, --defaults and --no-dashboard, and says what it does not use", () => {
    const key = join(home, "key");
    writeFileSync(key, "sk-test-not-real\n");
    const r = guarded(["--non-interactive", "--no-service", "--connect", "granola", "--defaults", "--no-dashboard", "--name", "Ann", "--api-key-file", key]);
    expect(r.out).toContain("the scripted setup does not use --connect");
    expect(r.out).not.toContain("[3/5]");
    expect(r.calls).not.toMatch(/bootstrap|enable|start/);
    expect(readFileSync(join(home, "data", "config.yaml"), "utf8")).not.toMatch(/service: true/);
    expect(r.status).toBe(0);
  });
  it("refuses a reserved agent ID before it writes anything", () => {
    const r = guarded(["--no-interactive", "--no-service", "--name", "Ann", "--agent", "web"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('The agent ID "web" is reserved');
    expect(existsSync(join(home, "data"))).toBe(false);
  });
});

describe("--owner-approval", () => {
  function withStore<T>(work: (store: AgentStore, db: ReturnType<typeof openDb>) => T): T {
    const db = openDb(join(home, "warden.db"));
    try { return work(new AgentStore(db, { chatByDefault: true }), db); } finally { db.close(); }
  }
  it("--defaults passes it to the interactive setup", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, WARDEN_HOME: home, WARDEN_SERVICE_PREFIX: "test.warden-scripted" };
    delete env.OPENROUTER_API_KEY;
    const r = spawnSync(process.execPath, ["scripts/setup.mjs", "--defaults", "--no-service", "--no-install", "--no-tailscale", "--no-path-edit",
      "--bin-dir", join(home, "bin"), "--agent", "example", "--owner-approval"], { cwd: pkg, env, encoding: "utf8", input: "" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(withStore((store) => store.get("example"))).toMatchObject({ approval_mode: "owner", chat_approval: false });
  });
  it("keeps the native flag of an existing agent, so the agent gets no form with chat approval off or on again", () => {
    const key = join(home, "key");
    writeFileSync(key, "sk-test-not-real\n");
    const args = ["--agent", "bot", "--api-key-file", key];
    const first = run(args);
    expect(first.status, first.out).toBe(0);
    withStore((_store, db) => db.prepare("UPDATE agents SET native_approval = 1, chat_approval = 1 WHERE id = 'bot'").run());
    const second = run([...args, "--owner-approval"]);
    expect(second.status, second.out).toBe(0);
    expect(withStore((store) => store.get("bot"))).toMatchObject({ approval_mode: "owner", chat_approval: false, skips_forms: true });
    expect(withStore((store) => store.setApprovalMode("bot", "client"))).toMatchObject({ chat_approval: true, skips_forms: true });
  });
});

describe("--skip numbers", () => {
  it("gives a deprecation note for numbers only", () => {
    expect(skipNumberNote(["services"])).toBeUndefined();
    expect(skipNumberNote(["3,agent"])).toContain("3 means services");
    expect(skipNumberNote(["3"])).toContain("deprecated");
  });
});

describe("setup with a stale dist/", () => {
  // A fake install: src/ marks a checkout, and its build writes a new dist/setup/plan.js. Without src/ it is a package.
  // Both copies of setupMode stop setup before it touches a data folder or a service.
  function runStale(checkout: boolean) {
    const repo = mkdtempSync(join(tmpdir(), "warden-upgrade-"));
    try {
      const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
      const plan = (rules: string) => `export const parseSkip = () => new Set(); export const skipNumberNote = () => undefined;
export const resolveHomeInput = (h) => h; export const judgeHome = () => ({ kind: "ok" }); export const maskKey = () => "****";
export const setupMode = () => { throw new Error("${rules} flag rules"); };\n`;
      write("scripts/setup.mjs", readFileSync("scripts/setup.mjs", "utf8"));
      if (checkout) write("src/.keep", "");
      write("dist/cli.js", "");
      write("dist/setup/plan.js", plan("stale"));
      write("dist/setup/paths.js", `export const paths = { home: () => "/nonexistent" };\n`);
      write("build.mjs", `import { writeFileSync } from "node:fs";\nwriteFileSync("dist/setup/plan.js", ${JSON.stringify(plan("fresh"))});\n`);
      write("package.json", JSON.stringify({ type: "module", scripts: { build: "node build.mjs" } }));
      const r = spawnSync(process.execPath, [join(repo, "scripts/setup.mjs"), "--no-install", "--no-service"], {
        cwd: repo, env: { ...process.env, WARDEN_HOME: home, WARDEN_SERVICE_PREFIX: "test.warden-scripted" }, encoding: "utf8", input: "",
      });
      return r.stdout + r.stderr;
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }

  it("builds a checkout before it reads the compiled flag rules", () => {
    const out = runStale(true);
    expect(out).toContain("Setup stopped: fresh flag rules");
    expect(out).not.toContain("stale");
  });
  it("does not build a package install", () => {
    expect(runStale(false)).toContain("Setup stopped: stale flag rules");
  });
});
