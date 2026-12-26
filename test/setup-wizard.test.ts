import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import type { Health } from "../src/doctor.js";
import { ACCOUNT_ID } from "../src/messages/email/uri.js";
import { CODEX_STEPS } from "../src/codex-setup.js";
import { AGENT_PICKS, agentConfig, agentIdProblem, agentPick } from "../src/setup/agent-config.js";
import { freeAccountId, isRemote } from "../src/setup/connect.js";
import { runInteractiveSetup, type InteractiveOptions, type SetupSystem } from "../src/setup/interactive.js";
import type { StepId } from "../src/setup/plan.js";
import { FakeTerminal, KEY, type Answer } from "./helpers/terminal.js";

// The whole wizard with a person at a fake terminal. The services, the sign-ins and the checks are fakes: nothing here calls
// launchctl or systemctl, opens a browser or reaches a source. Each test gets its own HOME in a new temp folder and removes only that folder.
const COLOR = { COLORTERM: "truecolor", TERM: "xterm-256color" };
const YES: Answer = { see: "Use these settings?", keys: [KEY.enter] };
const KEY_ANSWER: Answer = { see: "OpenRouter API key", keys: ["sk-or-not-real", KEY.enter] };
const pick = (see: string, ...keys: string[]): Answer => ({ see, keys: [...keys, KEY.enter] });

// A question that never shows would wait forever, so the limit is short.
describe("setup wizard", { timeout: 4000 }, () => {
  let userHome: string;
  let home: string;
  let savedKey: string | undefined;
  let commands: string[][];
  let connected: Set<string>;
  let installed: string[];

  const rowsOf = (id: string): Health[] => id === "whatsapp" ? [{ source: "whatsapp", status: "warn", detail: "not set up", unset: true }]
    : connected.has(id) ? [{ source: id === "google" ? "gmail alex" : id, status: "ok", detail: "connected" }]
    : [{ source: id, status: "warn", detail: "not connected", fix: `warden ${id} connect`, unset: true }];

  async function wizard(answers: Answer[], more: Partial<InteractiveOptions> = {}, system: Partial<SetupSystem> = {}) {
    const terminal = new FakeTerminal(answers);
    const code = await runInteractiveSetup({
      repo: "", home, packaged: true, skip: new Set<StepId>(), defaults: false, noTailscale: true, input: terminal.input, output: terminal, env: COLOR, ...more,
      system: {
        fullName: () => "Ann Example", username: "ann", platform: "darwin",
        services: { owner: (l) => installed.includes(l) ? "ours" : "free", loaded: (l) => installed.includes(l), running: (l) => installed.includes(l),
          install: async (spec) => { installed.push(spec.label); }, settleMs: 0, lingerEnabled: () => true, enableLinger: () => true },
        run: async (argv) => { commands.push(argv); connected.add(argv[0]!); return 0; },
        health: async (only) => only ? rowsOf(only) : [{ source: "warden", status: "ok", detail: "the server runs" }, ...["google", "granola", "notion", "whatsapp"].flatMap(rowsOf)],
        connect: { openUrl: () => {}, remote: false, readerBuilt: () => false, hasCargo: () => false },
        ...system,
      },
    });
    return { code, terminal, text: terminal.text };
  }
  const token = (id: string) => readFileSync(join(home, "tokens", id), "utf8").trim();

  beforeEach(() => {
    userHome = mkdtempSync(join(tmpdir(), "warden-wizard-"));
    vi.stubEnv("HOME", userHome);
    expect(homedir()).toBe(userHome);
    home = join(userHome, ".config", "warden");
    vi.stubEnv("WARDEN_HOME", home);
    vi.stubEnv("GOOGLE_CLIENT_ID", undefined); vi.stubEnv("GOOGLE_CLIENT_SECRET", undefined);
    savedKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    vi.stubEnv("SSH_CONNECTION", ""); vi.stubEnv("SSH_TTY", "");
    commands = []; connected = new Set(); installed = [];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = savedKey;
    rmSync(userHome, { recursive: true, force: true });
  });

  it("goes from an empty computer to connected sources and agents", async () => {
    const { code, terminal, text } = await wizard([YES, KEY_ANSWER, pick("Which sources", KEY.space, KEY.down, KEY.space),
      pick("Google client ID", "client-id"), pick("Google client secret", "client-secret"), pick("Google address", "Alex@Example.com"),
      pick("Which agents", KEY.down, KEY.space)]);
    expect(code).toBe(0);
    expect(terminal.left).toEqual([]);
    // The Gmail API is the default path of setup.
    expect(commands).toEqual([["google", "connect", "alex@example.com", "--id", "alex", "--path", "api"], ["granola", "connect"]]);
    const env = readFileSync(join(home, ".env"), "utf8");
    for (const line of ['OPENROUTER_API_KEY="sk-or-not-real"', 'GOOGLE_CLIENT_ID="client-id"', 'GOOGLE_CLIENT_SECRET="client-secret"']) expect(env).toContain(line);
    // The server started before Google had a client, so setup starts it again.
    expect(installed).toEqual(["dev.warden.server", "dev.warden.web", "dev.warden.server"]);
    expect(text).toMatch(/Setup complete[\s\S]*Sources +Google, Granola[\s\S]*Agents +Claude Code, Codex[\s\S]*Health +3 ok/);
    expect(text).toContain("Warden is ready. Open http://127.0.0.1:7420/");
    expect(text).toContain("This computer is ready");
    expect(text).toContain("Warden listens on this computer only");
    expect(text).not.toMatch(/this Mac|launchd/i);
    for (const secret of ["sk-or-not-real", "client-secret", token("claude-code"), token("codex")]) expect(terminal.written).not.toContain(secret);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });

  it("changes no config file of an agent, and prints a config without a frame", async () => {
    const { text } = await wizard([YES, KEY_ANSWER, pick("Which sources"), pick("Which agents", "a", "a", "a")]);
    for (const file of [".codex", ".cursor", ".claude", ".mcp.json", ".claude.json"]) expect(existsSync(join(homedir(), file))).toBe(false);
    expect(text).toContain('\n[mcp_servers.warden]\nurl = "http://127.0.0.1:7410/mcp"\nhttp_headers = { Authorization = "Bearer <token>" }\ntool_timeout_sec = 150\n');
    expect(text).not.toMatch(/bearer_token_env_var =|codex mcp add/);
    const json = /\n(\{\n[\s\S]*?\n\})\n/.exec(text)![1]!;
    expect(JSON.parse(json)).toEqual({ mcpServers: { warden: { type: "http", url: "http://127.0.0.1:7410/mcp", headers: { Authorization: "Bearer ${WARDEN_TOKEN}" } } } });
    for (const { id } of AGENT_PICKS) expect(token(id)).toMatch(/^wdn_/);
  });

  it("goes on after a source fails, and tries again when the owner asks", async () => {
    let tries = 0;
    const { code, text } = await wizard([YES, KEY_ANSWER, pick("Which sources", KEY.down, KEY.space, KEY.down, KEY.space),
      { see: "Granola is not connected. Try again?", keys: [KEY.enter] }, { see: "Notion is not connected. Try again?", keys: [KEY.up, KEY.enter] }, pick("Which agents")], {}, {
      run: async ([id], io) => {
        if (id === "notion" && ++tries === 2) { connected.add("notion"); return 0; }
        io.err(`${id} refused the sign-in.`);
        return 1;
      } });
    expect(code).toBe(0);
    expect(tries).toBe(2);
    // The failed source stays visible, and nothing says that all is well.
    expect(text).toMatch(/Failed +Granola: granola refused the sign-in\./);
    expect(text).toContain("Setup finished with problems");
    expect(text).toContain("Not connected: Granola.");
    expect(text).not.toMatch(/Setup complete|Warden is ready/);
    expect(text).toContain("granola refused the sign-in.");
    expect(text).toMatch(/Sources +Notion /);
    expect(token("claude-code")).toMatch(/^wdn_/);
  });

  it("skips Google without a client, and does not run the command", async () => {
    const { code, text } = await wizard([YES, KEY_ANSWER, pick("Which sources", KEY.space), pick("Google client ID"), pick("Which agents")]);
    expect(code).toBe(0);
    expect(commands).toEqual([]);
    expect(text).toContain("Google skipped");
  });

  it("shows WhatsApp as macOS only on Linux, and cannot select it", async () => {
    const { code, text } = await wizard([YES, KEY_ANSWER, pick("Which sources", "a"), pick("Google client ID"), pick("Which agents")], {}, { platform: "linux" });
    expect(code).toBe(0);
    expect(text).toMatch(/· WhatsApp +macOS only/);
    expect(commands.map(([id]) => id)).toEqual(["granola", "notion"]);
    expect(text).toContain("also after you log out");
    expect(text).not.toMatch(/this Mac/i);
  });

  it("skips WhatsApp without Rust and says how to add it", async () => {
    const { code, text } = await wizard([YES, KEY_ANSWER, pick("Which sources", KEY.up, KEY.space), pick("Which agents")]);
    expect(code).toBe(0);
    expect(text).toContain("Install Rust from https://rustup.rs, then run warden setup again.");
  });

  it("builds the WhatsApp reader, starts its service and asks for the access", async () => {
    let built = false;
    const { code, text } = await wizard([YES, KEY_ANSWER, pick("Which sources", KEY.up, KEY.space), { see: "Is Full Disk Access on", keys: [KEY.enter] }, pick("Which agents")], {}, {
      connect: { openUrl: () => {}, remote: false, hasCargo: () => true, readerBuilt: () => built, buildReader: async () => { built = true; return { ok: true, output: "raw cargo noise" }; } },
      health: async (only) => only === "whatsapp" ? [{ source: "whatsapp", status: "ok", detail: "the reader answers (12 chats)" }] : only ? rowsOf(only) : [] });
    expect(code).toBe(0);
    expect(installed.filter((l) => l === "dev.warden.whatsapp")).toHaveLength(2);
    expect(commands).toEqual([["whatsapp", "check"]]);
    expect(text).toContain("WhatsApp is connected");
    expect(text).not.toContain("raw cargo noise");
  });

  it.each([false, true])("starts a built WhatsApp reader only if needed (active %s)", async active => {
    if (active) installed.push("dev.warden.whatsapp");
    const { code } = await wizard([], { defaults: true, connect: ["whatsapp"] }, {
      connect: { openUrl: () => {}, remote: false, readerBuilt: () => true },
    });
    expect(code).toBe(0);
    expect(installed.filter(label => label === "dev.warden.whatsapp")).toHaveLength(1);
    expect(commands).toEqual([["whatsapp", "check"]]);
  });

  it("checks a built WhatsApp reader with --skip services --connect whatsapp", async () => {
    const { code, text } = await wizard([], { defaults: true, skip: new Set<StepId>(["services"]), connect: ["whatsapp"] }, {
      connect: { readerBuilt: () => true },
    });
    expect(installed).toEqual([]);
    expect(commands).toEqual([["whatsapp", "check"]]);
    expect(text).not.toContain("needs the background services");
    expect(code).toBe(0);
  });

  it("checks a built WhatsApp reader even if launchd fails to start it", async () => {
    const { code } = await wizard([], { defaults: true, connect: ["whatsapp"] }, {
      connect: { readerBuilt: () => true },
      services: {
        owner: () => "free", loaded: () => false, running: () => false, settleMs: 0,
        lingerEnabled: () => true, enableLinger: () => true,
        install: async spec => {
          installed.push(spec.label);
          if (spec.label === "dev.warden.whatsapp") throw new Error("Cannot start the reader.");
        },
      },
    });
    expect(installed).toContain("dev.warden.whatsapp");
    expect(commands).toEqual([["whatsapp", "check"]]);
    expect(code).toBe(0);
  });

  it("still requires services for a new WhatsApp reader", async () => {
    let built = false;
    const { code, text } = await wizard([], { defaults: true, skip: new Set<StepId>(["services"]), connect: ["whatsapp"] }, {
      connect: { hasCargo: () => true, readerBuilt: () => built, buildReader: async () => { built = true; return { ok: true, output: "" }; } },
    });
    expect(commands).toEqual([]);
    expect(text).toContain("needs the background services");
    expect(code).toBe(1);
  });

  it("shows the output of a reader build only when it fails", async () => {
    const { code, text } = await wizard([YES, KEY_ANSWER, pick("Which sources", KEY.up, KEY.space), { see: "Try again?", keys: [KEY.enter] }, pick("Which agents")], {}, {
      connect: { openUrl: () => {}, remote: false, hasCargo: () => true, readerBuilt: () => false, buildReader: async () => ({ ok: false, output: "error: linker not found" }) } });
    expect(code).toBe(0);
    expect(text).toContain("error: linker not found");
  });

  it("changes the folder, the owner and the services when asked", async () => {
    const { code } = await wizard([{ see: "Use these settings?", keys: [KEY.down, KEY.enter] }, { see: "Data folder", keys: ["~/picked", KEY.enter] }, { see: "Owner name", keys: ["Jay Owner", KEY.enter] },
      { see: "Run Warden in the background?", keys: [KEY.down, KEY.enter] }, YES, KEY_ANSWER, pick("Which sources"), pick("Which agents")]);
    expect(code).toBe(0);
    expect(installed).toEqual([]);
    expect(existsSync(home)).toBe(false);
    expect((parse(readFileSync(join(homedir(), "picked", "config.yaml"), "utf8")) as { subject: { name: string } }).subject.name).toBe("Jay Owner");
  });

  it("asks before it uses a folder with other files", async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "notes.txt"), "mine");
    const { code, text } = await wizard([{ see: "Use this folder anyway?", keys: [KEY.enter] }, { see: "Data folder for Warden", keys: [KEY.enter] }]);
    expect(code).toBe(1);
    expect(text).toContain("Setup stopped.");
    expect(readdirSync(home)).toEqual(["notes.txt"]);
  });

  it("keeps everything on a second run with Enter only", async () => {
    await wizard([YES, KEY_ANSWER, pick("Which sources"), pick("Which agents")]);
    const before = ["config.yaml", ".env", join("tokens", "claude-code")].map((f) => readFileSync(join(home, f), "utf8"));
    const { code, terminal, text } = await wizard([{ see: "Continue with this setup?", keys: [KEY.enter] }, pick("Which sources"), pick("Which agents")]);
    expect(code).toBe(0);
    expect(terminal.left).toEqual([]);
    expect(text).toContain("has a token, select it to show its config");
    expect(text).not.toContain("OpenRouter API key");
    expect(["config.yaml", ".env", join("tokens", "claude-code")].map((f) => readFileSync(join(home, f), "utf8"))).toEqual(before);
  });

  it("signs in again to a Google account that Warden has, and never reuses its ID", () => {
    expect(freeAccountId("alex@example.com", [])).toBe("alex");
    expect(freeAccountId("alex@example.com", [{ id: "alex" }])).toBe("alex-example-com");
    expect(freeAccountId("alex@example.com", [{ id: "alex" }, { id: "alex-example-com" }])).toBe("alex-example-com-2");
    expect(freeAccountId("_alex@example.com", [])).toBe("alex");
    for (const address of ["_alex@example.com", "-@example.com", "+@example.com", "...a@example.com", `${"_".repeat(40)}b@example.com`]) expect(freeAccountId(address, [])).toMatch(ACCOUNT_ID);
  });

  it("keeps an account ID at 32 characters or less with a long collision suffix", () => {
    const address = `${"a".repeat(40)}@example.com`;
    const accounts: { id: string }[] = [];
    for (let i = 0; i < 1010; i++) {
      const id = freeAccountId(address, accounts);
      expect(id).toMatch(ACCOUNT_ID);
      accounts.push({ id });
    }
    expect(new Set(accounts.map((a) => a.id)).size).toBe(1010);
    expect(accounts.at(-1)!.id).toMatch(/^a+-\d{4}$/);
  });

  it("stops on Ctrl-C with 130 and keeps what is done", async () => {
    const { code, terminal, text } = await wizard([YES, KEY_ANSWER, { see: "Which sources", keys: [KEY.cancel] }]);
    expect(code).toBe(130);
    expect(text).toContain("Setup stopped. Run warden setup to continue.");
    expect(terminal.raw).toBe(false);
    expect(existsSync(join(home, "config.yaml"))).toBe(true);
  });

  it("uses the paste sign-in when no browser can open here", async () => {
    await wizard([YES, KEY_ANSWER, pick("Which sources", KEY.down, KEY.space), pick("Which agents")], {}, { connect: { openUrl: () => {}, remote: true, readerBuilt: () => false } });
    expect(commands).toEqual([["granola", "connect", "--paste"]]);
    expect(isRemote({ SSH_CONNECTION: "x" }, "darwin")).toBe(true);
    expect(isRemote({}, "linux")).toBe(true);
    expect(isRemote({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(false);
    expect(isRemote({}, "darwin")).toBe(false);
  });

  it("says that the server waits when there is no API key", async () => {
    const { code, text } = await wizard([YES, pick("OpenRouter API key"), pick("Which sources"), pick("Which agents")]);
    expect(code).toBe(0);
    expect(text).toContain("waits for your OpenRouter API key");
    expect(text).toContain("Almost there.");
  });

  it("asks nothing with --defaults on a terminal", async () => {
    const { code, terminal, text } = await wizard([], { defaults: true });
    expect(code).toBe(0);
    expect(terminal.raw).toBe(false);
    expect(text).toContain("Setup complete");
    expect(commands).toEqual([]);
    expect(token("claude-code")).toMatch(/^wdn_/);
  });

  it.each([["NO_COLOR", { NO_COLOR: "1" }], ["TERM=dumb", { TERM: "dumb" }]])("works with numbers and no escape code with %s", async (_name, env) => {
    const { code, terminal } = await wizard([{ see: "Use these settings?", keys: ["\n"] }, { see: "OpenRouter API key", keys: ["sk-or-not-real", "\r"] }, { see: "Which sources", keys: ["2\n"] }, { see: "Which agents", keys: ["1,3\n"] }], { env });
    expect(code).toBe(0);
    expect(commands).toEqual([["granola", "connect"]]);
    expect(token("cursor")).toMatch(/^wdn_/);
    expect(terminal.written).not.toContain("\x1b");
    expect(terminal.written).not.toContain("sk-or-not-real");
  });

  it("does not save the shell key when the input ends at the question, with NO_COLOR", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-from-shell";
    const { terminal } = await wizard([{ see: "Use these settings?", keys: ["\n"] }, { see: "from your shell", keys: [KEY.eof] }], { env: { NO_COLOR: "1" } });
    expect(existsSync(join(home, ".env"))).toBe(false);
    expect(terminal.raw).toBe(false);
    expect(terminal.written).not.toContain("sk-or-from-shell");
  });

  it.each(["web", "funnel", "funnel-upstream"])("refuses the reserved agent ID %s before it does anything", async (agent) => {
    const { code, text } = await wizard([], { agent });
    expect(code).toBe(1);
    expect(text).toContain(`The agent ID "${agent}" is reserved`);
    expect(text).not.toMatch(/token rotate|token show/);
    expect(existsSync(home)).toBe(false);
  });

  const callback = "http://127.0.0.1:7412/oauth/google/callback?state=st&code=4/0Asecret-code";
  it.each([["a full address with colors", callback, COLOR], ["a raw code with colors", "4/0Asecret-code", COLOR],
    ["a full address without colors", callback, { NO_COLOR: "1" }], ["a raw code without colors", "4/0Asecret-code", { NO_COLOR: "1" }]])("never shows %s that the owner pastes", async (_name, pasted, env) => {
    const got: string[] = [];
    const live = env === COLOR;
    const enter = live ? KEY.enter : "\n";
    const { terminal } = await wizard([{ see: "Use these settings?", keys: [enter] }, { see: "OpenRouter API key", keys: ["sk-or-not-real", "\r"] },
      // An empty line is no answer, so the question comes again.
      { see: "Paste the address", keys: ["\r"] }, { see: "Paste the address", keys: [pasted, "\r"] }, { see: "Which agents", keys: [enter] }], { env, connect: ["granola"] }, {
      connect: { openUrl: () => {}, remote: true, readerBuilt: () => false },
      run: async (argv, io) => { commands.push(argv); got.push(await io.prompt!("Paste the address or the code: ")); connected.add(argv[0]!); return 0; } });
    expect(got).toEqual([pasted]);
    expect(commands).toEqual([["granola", "connect", "--paste"]]);
    expect(terminal.left).toEqual([]);
    expect(terminal.written).not.toMatch(/secret-code|state=st/);
  });

  it("never asks with --defaults --connect google, on a terminal and on a pipe", async () => {
    let noInput: boolean | undefined;
    let prompt: unknown = "unset";
    const run: SetupSystem["run"] = async (argv, io) => { commands.push(argv); noInput = io.noInput; prompt = io.prompt; connected.add(argv[0]!); return 0; };
    const connect = { openUrl: () => {}, remote: false, readerBuilt: () => false };
    const good = await wizard([], { defaults: true, connect: ["google"], googleAddress: "alex@example.com" }, { run, connect });
    expect(good.code).toBe(0);
    expect(commands).toEqual([["google", "connect", "alex@example.com", "--id", "alex", "--path", "api"]]);
    expect({ noInput, prompt }).toEqual({ noInput: true, prompt: undefined });
    // Without the address, or without a browser, the source fails at once. The rest of setup goes on.
    commands = [];
    const lines: string[] = [];
    const missing = await wizard([], { defaults: true, connect: ["google", "granola"], out: (l) => lines.push(l) }, { run, connect });
    expect(missing.code).toBe(1);
    expect(commands).toEqual([["granola", "connect"]]);
    expect(lines.join("\n")).toMatch(/no address given\. Add --google-address/);
    expect(lines.join("\n")).not.toContain("Warden is ready.");
    commands = [];
    const remote = await wizard([], { defaults: true, connect: ["google"], googleAddress: "alex@example.com" }, { run, connect: { ...connect, remote: true } });
    expect(remote.code).toBe(1);
    expect(commands).toEqual([]);
    expect(remote.text).toContain("no browser can open here");
  });

  it("returns 1 when a source in --connect fails, and still connects the others", async () => {
    const { code, text } = await wizard([], { defaults: true, connect: ["granola", "notion"] }, {
      run: async ([id], io) => { commands.push([id!]); if (id === "granola") { io.err("Granola refused the sign-in."); return 1; } connected.add(id!); return 0; } });
    expect(code).toBe(1);
    expect(commands).toEqual([["granola"], ["notion"]]);
    expect(text).toMatch(/Failed +Granola: Granola refused the sign-in\./);
    expect(text).toMatch(/Sources +Notion /);
    expect(text).not.toMatch(/Setup complete|Warden is ready/);
  });

  it("never lists a failed source as connected, also when its check is not a failure", async () => {
    connected.add("granola");
    const { code, text } = await wizard([], { defaults: true, connect: ["granola", "notion"] }, {
      run: async ([id], io) => { if (id === "granola") { io.err("Granola refused the sign-in."); return 1; } connected.add(id!); return 0; } });
    expect(code).toBe(1);
    expect(text).toMatch(/Failed +Granola: Granola refused the sign-in\./);
    expect(text).toMatch(/Sources +Notion /);
    expect(text).not.toMatch(/Sources +[^\n]*Granola/);
  });

  it.each([false, true])("never waits for the Google address on an open pipe (--defaults: %s)", async (defaults) => {
    const keyFile = join(userHome, "key");
    writeFileSync(keyFile, "sk-or-not-real\n");
    // This pipe stays open and never gives a line, so a read would wait until the time limit of the test.
    const pipe = new PassThrough();
    const lines: string[] = [];
    const { code } = await wizard([], { defaults, apiKeyFile: keyFile, connect: ["google"], input: pipe as unknown as InteractiveOptions["input"], out: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(commands).toEqual([]);
    expect(pipe.listenerCount("data") + pipe.listenerCount("readable")).toBe(0);
    expect(lines.join("\n")).toContain("no address given. Add --google-address you@example.com");
    expect(lines).not.toContain("Warden is ready.");
  });

  it.each(["terminal", "pipe"])("keeps a failed google connect a failure on a %s, also when the account exists", async (where) => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { code, text } = await wizard([], { defaults: true, connect: ["google"], googleAddress: "alex@example.com", ...(where === "pipe" ? { out: (l: string) => lines.push(l) } : {}) }, {
      run: async (argv, io) => { commands.push(argv); io.err("Gmail API is off in this project."); return 1; },
      health: async (only) => only === "google" ? [{ source: "gmail alex", status: "warn", detail: "not checked or not available", fix: "warden google check alex" }] : only ? rowsOf(only) : [] });
    vi.mocked(console.error).mockRestore();
    const shown = text + lines.join("\n");
    expect(code).toBe(1);
    expect(commands).toHaveLength(1);
    expect(shown).toMatch(/Google: Gmail API is off in this project\./);
    expect(shown).not.toMatch(/Google is connected|Setup complete|Warden is ready/);
  });

  it.each([["a person", false], ["--defaults", true]])("fails --connect whatsapp without Rust, with %s", async (_name, defaults) => {
    const { code, text } = await wizard(defaults ? [] : [YES, KEY_ANSWER, pick("Which agents")], { defaults, connect: ["whatsapp"] });
    expect(code).toBe(1);
    expect(text).toContain("Install Rust from https://rustup.rs");
    expect(text).toContain("Setup finished with problems");
    expect(text).toContain("Not connected: WhatsApp.");
    expect(text).not.toMatch(/Setup complete|Warden is ready/);
  });

  it("fails --connect whatsapp on Linux, and still connects the others", async () => {
    const { code, text } = await wizard([], { defaults: true, connect: ["whatsapp", "granola"] }, { platform: "linux" });
    expect(code).toBe(1);
    expect(commands).toEqual([["granola", "connect"]]);
    expect(text).toMatch(/Failed +WhatsApp: it needs macOS/);
    expect(text).not.toMatch(/Unknown source|Warden is ready/);
  });

  describe("a loaded server without a process", () => {
    const down: Health = { source: "warden", status: "fail", detail: "the server does not run", fix: "warden service start" };
    const services = { owner: () => "ours" as const, loaded: () => true, running: (l: string) => !l.endsWith(".server"), install: async () => {}, settleMs: 0, lingerEnabled: () => true, enableLinger: () => true };
    const withKey = () => { const file = join(userHome, "key"); writeFileSync(file, "sk-or-not-real\n"); return { defaults: true, apiKeyFile: file }; };

    it.each(["terminal", "pipe"])("is not ready and gives 1 on a %s", async (where) => {
      const lines: string[] = [];
      const { code, text } = await wizard([], { ...withKey(), ...(where === "pipe" ? { out: (l: string) => lines.push(l) } : {}) }, { services, health: async (only) => !only || only === "service" ? [down] : rowsOf(only) });
      const shown = text + lines.join("\n");
      expect(code).toBe(1);
      expect(shown).toMatch(/Warden server does not run/);
      expect(shown).not.toMatch(/Setup complete|Warden is ready|Warden and the dashboard run/);
    });

    it.each(["terminal", "pipe"])("is ready on a %s when the server runs at the second look", async (where) => {
      const lines: string[] = [];
      let looks = 0;
      const { code, text } = await wizard([], { ...withKey(), ...(where === "pipe" ? { out: (l: string) => lines.push(l) } : {}) }, {
        health: async () => [looks++ ? { source: "warden", status: "ok", detail: "the server runs" } : down] });
      expect(code).toBe(0);
      expect(looks).toBe(2);
      expect(text + lines.join("\n")).toContain("Warden is ready.");
    });

    it.each(["the first look", "the second look"])("is not ready when another check throws at %s", async (when) => {
      let full = 0;
      let service = 0;
      const { code, text } = await wizard([], withKey(), { services, health: async (only) => {
        if (!only) { full++; if (when === "the first look") throw new Error("whatsapp check broke"); return [down]; }
        if (only !== "service") return rowsOf(only);
        service++;
        if (when === "the second look") throw new Error("the retry broke");
        return [down];
      } });
      expect(code).toBe(1);
      expect(full).toBe(1);
      expect(service).toBe(when === "the first look" ? 2 : 1);
      expect(text).toContain("The Warden server does not run.");
      expect(text).toContain("warden service start");
      if (when === "the first look") expect(text).toContain("whatsapp check broke");
      expect(text).not.toMatch(/Setup complete|Warden is ready/);
    });

    it("is not ready when the full check and the server check both throw", async () => {
      const looks: string[] = [];
      const { code, text } = await wizard([], withKey(), { services, health: async (only) => {
        if (only && only !== "service") return rowsOf(only);
        looks.push(only ?? "full");
        throw new Error(only ? "the server check broke" : "whatsapp check broke");
      } });
      expect(code).toBe(1);
      expect(looks).toEqual(["full", "service"]);
      expect(text).toContain("Setup finished with problems");
      expect(text).toContain("Setup could not check the Warden server.");
      expect(text).toContain("whatsapp check broke");
      expect(text).toContain("the server check broke");
      expect(text).not.toMatch(/Setup complete|Warden is ready/);
    });

    it("keeps the failed server on a pipe when the second look throws", async () => {
      const lines: string[] = [];
      let looks = 0;
      const { code } = await wizard([], { ...withKey(), out: (l) => lines.push(l) }, { services, health: async () => { if (looks++) throw new Error("the retry broke"); return [down]; } });
      expect(code).toBe(1);
      expect(looks).toBe(2);
      expect(lines.join("\n")).toContain("the Warden server does not run");
    });

    it("is not ready on a pipe when the server waits for the API key, and gives 0", async () => {
      const lines: string[] = [];
      const { code } = await wizard([], { defaults: true, out: (l) => lines.push(l) }, { services, health: async () => [down] });
      expect(code).toBe(0);
      expect(lines.join("\n")).toContain("Almost there. The Warden server waits for your OpenRouter API key.");
      expect(lines).not.toContain("Warden is ready.");
    });

    it("does not count when setup skips the services", async () => {
      const { code } = await wizard([], { ...withKey(), skip: new Set<StepId>(["services"]) }, { services, health: async () => [down] });
      expect(code).toBe(0);
    });
  });

  const googleOnly = [YES, KEY_ANSWER, pick("Which sources", KEY.space)];
  it("restarts the server before the sign-in, and keeps a failed restart visible", async () => {
    const events: string[] = [];
    let serverStarts = 0;
    const services = { owner: (l: string) => installed.includes(l) ? "ours" as const : "free" as const, loaded: (l: string) => installed.includes(l), running: (l: string) => installed.includes(l),
      install: async (spec: { label: string }) => {
        if (spec.label === "dev.warden.server" && ++serverStarts === 2) { events.push("restart"); throw new Error("launchd said no"); }
        installed.push(spec.label);
      }, settleMs: 0, lingerEnabled: () => true, enableLinger: () => true };
    const { code, text } = await wizard([...googleOnly, pick("Google client ID", "client-id"), pick("Google client secret", "client-secret"), pick("Google address", "alex@example.com"), pick("Which agents")], {}, {
      services, run: async (argv) => { events.push("sign-in"); connected.add(argv[0]!); return 0; } });
    expect(events).toEqual(["restart", "sign-in"]);
    expect(code).toBe(1);
    expect(text).toContain("Warden did not restart");
    expect(text).toContain("launchd said no");
    expect(text).toContain("\nwarden service restart\n");
    expect(text).toContain("Setup finished with problems");
  });

  it("asks before it saves a Google client that is only in the shell", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "shell-id"); vi.stubEnv("GOOGLE_CLIENT_SECRET", "shell-secret");
    const { terminal } = await wizard([...googleOnly, pick("Save the Google client from your shell"), pick("Google address", "alex@example.com"), pick("Which agents")]);
    expect(readFileSync(join(home, ".env"), "utf8")).toMatch(/GOOGLE_CLIENT_ID="shell-id"\n+GOOGLE_CLIENT_SECRET="shell-secret"/);
    expect(installed).toEqual(["dev.warden.server", "dev.warden.web", "dev.warden.server"]);
    expect(commands).toHaveLength(1);
    expect(terminal.written).not.toContain("shell-secret");
  });

  it.each(["terminal", "pipe"])("fails Google without a person on a %s when its client is only in the shell", async (where) => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "shell-id"); vi.stubEnv("GOOGLE_CLIENT_SECRET", "shell-secret");
    const lines: string[] = [];
    const run = () => wizard([], { defaults: true, connect: ["google"], googleAddress: "alex@example.com", ...(where === "pipe" ? { out: (l: string) => lines.push(l) } : {}) });
    const { code, text } = await run();
    const shown = text + lines.join("\n");
    expect(code).toBe(1);
    expect(commands).toEqual([]);
    expect(shown.replace(/[\s│]+/g, " ")).toMatch(/only in your shell.*Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .*\.env, or run warden setup in a terminal/);
    expect(shown).toMatch(/Google: the Google client is not saved in \.env/);
    expect(shown).not.toMatch(/shell-id|shell-secret|Setup complete|Warden is ready/);
    // The same run works when .env has the client.
    writeFileSync(join(home, ".env"), "GOOGLE_CLIENT_ID=file-id\nGOOGLE_CLIENT_SECRET=file-secret\n");
    expect((await run()).code).toBe(0);
    expect(commands).toHaveLength(1);
  });

  it("saves nothing from the shell after a no, and signs in with the client that it saved", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "shell-id"); vi.stubEnv("GOOGLE_CLIENT_SECRET", "shell-secret");
    let seen: string | undefined = "unset";
    await wizard([...googleOnly, pick("Save the Google client from your shell", KEY.down), pick("Google client ID", "own-id"), pick("Google client secret", "own-secret"),
      pick("Google address", "alex@example.com"), pick("Which agents")], {}, { run: async (argv) => { seen = process.env.GOOGLE_CLIENT_ID; connected.add(argv[0]!); return 0; } });
    const env = readFileSync(join(home, ".env"), "utf8");
    expect(env).toContain('GOOGLE_CLIENT_ID="own-id"');
    expect(env).not.toContain("shell-");
    // The shell value would win over the file, so setup removes it from its own process.
    expect(seen).toBeUndefined();
  });

  it("keeps --no-dashboard as the default after Change something", async () => {
    const { code } = await wizard([{ see: "Use these settings?", keys: [KEY.down, KEY.enter] }, pick("Data folder"), pick("Owner name"), pick("Run Warden in the background?"),
      pick("Run the dashboard in the background too?"), YES, KEY_ANSWER, pick("Which sources"), pick("Which agents")], { dashboard: false });
    expect(code).toBe(0);
    expect(installed).toEqual(["dev.warden.server"]);
    expect((parse(readFileSync(join(home, "config.yaml"), "utf8")) as { web?: { service?: boolean } }).web?.service).toBeUndefined();
  });

  it("selects the data folder in each command, also with two spaces in the path", async () => {
    home = join(userHome, "my  data");
    vi.stubEnv("WARDEN_HOME", home);
    const { code, text } = await wizard([YES, KEY_ANSWER, pick("Which sources"), pick("Which agents", KEY.down, KEY.down, KEY.space)], { homeFromFlag: true });
    expect(code).toBe(0);
    const lines = text.split("\n");
    expect(lines).toContain(`export WARDEN_TOKEN="$(WARDEN_HOME='${home}' warden token show claude-code --print)"`);
    expect(lines).toContain(`WARDEN_HOME='${home}' warden token show cursor`);
    expect(lines).toContain(`WARDEN_HOME='${home}' warden token show web`);
    expect(lines).toContain(`export WARDEN_HOME="${home}"`);
  });

  it.each([{}, { FORCE_COLOR: "3" }])("prints the plain lines when the output is a pipe with %o", async env => {
    const terminal = new FakeTerminal([]);
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
    const code = await runInteractiveSetup({ repo: "", home, packaged: true, skip: new Set<StepId>(["services"]), defaults: true, noTailscale: true, input: terminal.input,
      output: { write: (s) => { lines.push(s); } }, env, system: { fullName: () => "Ann", username: "ann" } });
    log.mockRestore();
    expect(code).toBe(0);
    expect(lines).toContain("[5/5] Creating an access token for Claude Code... done");
    expect(lines.join("\n")).not.toMatch(/\x1b|[◆◇╭]/);
  });
});

describe("agent config", () => {
  const o = { url: "http://127.0.0.1:7410/mcp", macos: true };
  const text = (id: string, more = {}) => agentConfig(agentPick(id), { ...o, ...more }).flatMap((p) => "copy" in p ? p.copy : [p.say]).join("\n");
  it("puts no token in a command that other processes can read", () => {
    for (const { id } of AGENT_PICKS) expect(text(id)).not.toMatch(/--header|wdn_/);
    expect(text("claude-code")).toContain('\nexport WARDEN_TOKEN="$(warden token show claude-code --print)"\nclaude');
  });
  it("gives one Codex setup, with a command that pipes the saved token or asks for it", () => {
    expect(text("codex")).toContain("Codex CLI and Codex Desktop");
    for (const saved of [true, false]) {
      const shown = text("codex", { saved });
      const steps = CODEX_STEPS.map((step, i) => shown.indexOf(`\n${i + 1}. ${step.replace(/`if [^`]+`/, "the command below").replaceAll("`", "")}\n`));
      // The check has its own line, because the terminal view wraps the other text.
      const check = /\nif [^\n]+(?:\n  [^\n]+)+; fi\n/.exec(shown)!;
      expect(check[0].trim().replace(/\n +/g, " ")).toBe(/`(if [^`]+)`/.exec(CODEX_STEPS[0]!)![1]);
      for (const line of check[0].split("\n")) expect(line.length).toBeLessThanOrEqual(80);
      for (const shell of ["/bin/bash", "/bin/zsh"].filter((s) => existsSync(s))) {
        const home = mkdtempSync(join(tmpdir(), "warden-check-"));
        const says = () => spawnSync(shell, ["-c", check[0]], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } }).stdout.trim();
        try {
          mkdirSync(join(home, ".codex"));
          writeFileSync(join(home, ".codex", "config.toml"), "");
          expect(says()).toBe("OK");
          linkSync(join(home, ".codex", "config.toml"), join(home, "other"));
          expect(says()).toBe("STOP");
        } finally { rmSync(home, { recursive: true, force: true }); }
      }
      steps.splice(1, 0, check.index);
      // The checks and chmod come before the token.
      const order = [...steps, shown.indexOf("in place of <token>") + 1 || shown.indexOf("Replace <token>")];
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    }
    expect(text("codex")).toContain('http_headers = { Authorization = "Bearer <token>" }\ntool_timeout_sec = 150\n');
    expect(text("codex")).toContain("\nwarden token show codex --print |\nMCP_URL='http://127.0.0.1:7410/mcp' \\\n/usr/bin/perl -e '\n");
    expect(text("codex", { saved: false })).toContain("read -rs token");
    expect(text("codex", { saved: false })).not.toContain("warden token show");
    for (const saved of [true, false]) expect(text("codex", { saved })).not.toMatch(/WARDEN_TOKEN|codex mcp add/);
  });
  // "warden setup" leaves saved out, and "warden agent add" gives it.
  it.each([{}, { saved: true }])("keeps each line to copy in 80 characters, with the pipe: %j (review 5 m2)", (more) => {
    for (const macos of [true, false]) for (let n = 1; n <= 64; n++) for (const id of ["codex", "codex-" + "a".repeat(n - 1)].filter((s) => s.length <= 64)) {
      for (const home of [undefined, "/h/" + "d".repeat(n), "/h/it's " + "d".repeat(n + 60)]) {
        const lines = agentConfig(agentPick(id), { ...o, macos, ...more, ...(home ? { home } : {}) }).flatMap((p) => "copy" in p ? p.copy : []);
        for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(80);
        expect(lines.filter((line) => line.endsWith(" --print |"))).toHaveLength(1);
      }
    }
  });
  it("prints the token on Linux, where there is no pbcopy", () => {
    expect(text("cursor")).toContain("\nwarden token show cursor");
    expect(text("cursor", { macos: false })).toContain("\nwarden token show cursor --print");
  });
  it("knows the reserved IDs", () => {
    expect(agentIdProblem("web")).toContain("reserved");
    expect(agentIdProblem("claude-code")).toBeUndefined();
  });
  it("knows the client of an ID from --agent", () => {
    expect(agentPick("codex-work")).toMatchObject({ client: "codex" });
    expect(agentPick("bot")).toMatchObject({ client: "custom" });
  });
});
