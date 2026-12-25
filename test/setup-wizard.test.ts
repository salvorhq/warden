import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import type { Health } from "../src/doctor.js";
import { AGENT_PICKS, agentConfig, agentPick } from "../src/setup/agent-config.js";
import { freeAccountId, isRemote } from "../src/setup/connect.js";
import { runInteractiveSetup, type InteractiveOptions, type SetupSystem } from "../src/setup/interactive.js";
import type { StepId } from "../src/setup/plan.js";
import { FakeTerminal, KEY, type Answer } from "./helpers/terminal.js";

// The whole wizard with a person at a fake terminal. The services, the sign-ins and the checks are fakes: nothing here calls
// launchctl or systemctl, opens a browser or reaches a source. test/setup.ts points HOME at an empty temp folder.
const COLOR = { COLORTERM: "truecolor", TERM: "xterm-256color" };
const YES: Answer = { see: "Use these settings?", keys: [KEY.enter] };
const KEY_ANSWER: Answer = { see: "OpenRouter API key", keys: ["sk-or-not-real", KEY.enter] };
const pick = (see: string, ...keys: string[]): Answer => ({ see, keys: [...keys, KEY.enter] });

// A question that never shows would wait forever, so the limit is short.
describe("setup wizard", { timeout: 4000 }, () => {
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
    home = join(homedir(), ".config", "warden");
    process.env.WARDEN_HOME = home;
    savedKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    vi.stubEnv("SSH_CONNECTION", ""); vi.stubEnv("SSH_TTY", "");
    commands = []; connected = new Set(); installed = [];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = savedKey;
    for (const dir of readdirSync(homedir())) rmSync(join(homedir(), dir), { recursive: true, force: true });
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
    expect(text).toMatch(/Setup complete[\s\S]*Sources +Google, Granola[\s\S]*Agents +Claude Code, Codex CLI[\s\S]*Health +3 ok/);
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
    expect(text).toContain('\n[mcp_servers.warden]\nurl = "http://127.0.0.1:7410/mcp"\nbearer_token_env_var = "WARDEN_TOKEN"\ntool_timeout_sec = 90\n');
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
    expect(text).toContain("Install Rust from https://rustup.rs");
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

  it("prints the plain lines when the output is a pipe", async () => {
    const terminal = new FakeTerminal([]);
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
    const code = await runInteractiveSetup({ repo: "", home, packaged: true, skip: new Set<StepId>(["services"]), defaults: true, noTailscale: true, input: terminal.input,
      output: { write: (s) => { lines.push(s); } }, env: {}, system: { fullName: () => "Ann", username: "ann" } });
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
    expect(text("codex")).toContain('\nexport WARDEN_TOKEN="$(warden token show codex --print)"\ncodex');
  });
  it("prints the token on Linux, where there is no pbcopy", () => {
    expect(text("cursor")).toContain("\nwarden token show cursor");
    expect(text("cursor", { macos: false })).toContain("\nwarden token show cursor --print");
  });
  it("knows the client of an ID from --agent", () => {
    expect(agentPick("codex-work")).toMatchObject({ client: "codex" });
    expect(agentPick("bot")).toMatchObject({ client: "custom" });
  });
});
