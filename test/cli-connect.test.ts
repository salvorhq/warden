import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { connect } from "../src/cli/connect.js";
import type { Command, Ctx, IO } from "../src/cli/shared.js";
import { createUi } from "../src/cli/ui.js";
import { RevocationError, TokenRefusalError } from "../src/google/oauth.js";
import { FakeTerminal, KEY, type Answer } from "./helpers/terminal.js";

const mocks = vi.hoisted(() => ({
  platform: "darwin",
  google: vi.fn<Command>(), granola: vi.fn<Command>(), notion: vi.fn<Command>(),
  reader: vi.fn(), config: vi.fn(),
}));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), platform: () => mocks.platform }));
vi.mock("../src/cli/google.js", () => ({ google: mocks.google }));
vi.mock("../src/cli/granola.js", () => ({ granola: mocks.granola }));
vi.mock("../src/cli/notion.js", () => ({ notion: mocks.notion }));
vi.mock("../src/config.js", async original => ({ ...await original<typeof import("../src/config.js")>(), loadConfig: mocks.config }));
vi.mock("../src/setup/connect.js", async original => ({
  ...await original<typeof import("../src/setup/connect.js")>(), connectWhatsApp: mocks.reader,
}));

const { down, up, enter, cancel } = KEY;
const choose = (...keys: string[]) => ({ see: "Choose an integration", keys });
function terminal(...answers: Answer[]) {
  const screen = new FakeTerminal(answers);
  const io: IO = { ui: createUi({ stream: screen, env: {} }), in: screen.input, out: vi.fn(), err: vi.fn() };
  return { screen, io };
}

beforeEach(() => {
  mocks.platform = "darwin";
  for (const command of [mocks.google, mocks.granola, mocks.notion]) command.mockResolvedValue(0);
  mocks.config.mockReturnValue({});
  mocks.reader.mockResolvedValue({ state: "connected" });
  vi.stubEnv("SSH_CONNECTION", "remote");
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

it.each(["google", "granola", "notion"] as const)("forwards all %s arguments on pipes and terminals", async source => {
  const args = source === "google" ? ["alex@example.com", "--id", "work", "--paste"] : ["--paste"];
  for (const io of [terminal().io, { out: vi.fn(), err: vi.fn() }]) {
    expect(await runCli(["connect", source, ...args], io)).toBe(0);
    expect(mocks[source]).toHaveBeenLastCalledWith("connect", args, expect.anything());
  }
});

it.each([false, true])("uses a free Google ID or signs in again for an existing address (known %s)", async known => {
  const { io, screen } = terminal(choose(enter), { see: "Google address", keys: ["Alex@example.com", enter] },
    ...(known ? [] : [{ see: "Account ID", keys: ["alex", enter] }, { see: "already exists", keys: ["\x15", enter] }]));
  const accounts = [{ id: "alex", address: known ? "alex@example.com" : "alex@work.example" }];
  const openManaged = () => ({ app: { emailAccounts: { list: () => accounts } } });
  expect(await connect(undefined, [], { io, openManaged, apps: [] } as unknown as Ctx)).toBe(0);
  const [action, args] = mocks.google.mock.calls[0]!;
  expect(action).toBe(known ? "reconsent" : "connect");
  expect(args).toEqual(known ? ["alex", "--paste"] : ["alex@example.com", "--id", "alex-example-com", "--path", "api", "--paste"]);
  expect(screen.raw).toBe(false);
  expect(screen.left).toEqual([]);
});

it("uses the Granola command and hides the callback in remote mode", async () => {
  const { io, screen } = terminal(choose(down, enter), { see: "Paste the address", keys: ["private-callback", enter] });
  mocks.granola.mockImplementationOnce(async (_action, args, ctx) => {
    expect(args).toEqual(["--paste"]);
    expect(await ctx.io.prompt!("Paste the address: ")).toBe("private-callback");
    ctx.io.out("Connected \x1b[2Jmeeting\u202e\u2800" + "文".repeat(90));
    return 0;
  });
  expect(await runCli(["connect"], io)).toBe(0);
  expect(mocks.granola).toHaveBeenCalledOnce();
  expect(screen.written).not.toMatch(/private-callback|\x1b\[2J|\u202e|\u2800/);
  expect(screen.raw).toBe(false);
});

it("skips WhatsApp outside macOS and starts the local Notion command", async () => {
  mocks.platform = "linux";
  vi.stubEnv("SSH_CONNECTION", "");
  vi.stubEnv("SSH_TTY", "");
  vi.stubEnv("DISPLAY", ":1");
  const { io, screen } = terminal(choose(up, up, up, enter));
  expect(await runCli(["connect"], io)).toBe(0);
  expect(screen.text).toContain("macOS only");
  expect(mocks.notion).toHaveBeenCalledWith("connect", [], expect.anything());
  expect(await runCli(["connect", "whatsapp"], io)).toBe(1);
  expect(io.err).toHaveBeenCalledWith("WhatsApp requires macOS.");
  expect(mocks.reader).not.toHaveBeenCalled();
});

it("delegates WhatsApp to the same reader setup from all three entry points", async () => {
  const { io, screen } = terminal(choose(up, enter));
  expect(await runCli(["connect"], io)).toBe(0);
  expect(screen.text).toContain("warden connect");
  expect(screen.text).not.toContain("warden whatsapp enable");
  expect(await runCli(["connect", "whatsapp"], { out() {}, err() {} })).toBe(0);
  expect(await runCli(["whatsapp", "enable"], terminal().io)).toBe(0);
  expect(mocks.reader).toHaveBeenCalledTimes(3);
  expect(mocks.reader.mock.calls[1]![0].prompter).toBeUndefined();
});

it("tells the owner to retry whatsapp enable after they install Rust", async () => {
  const { connectWhatsApp } = await vi.importActual<typeof import("../src/setup/connect.js")>("../src/setup/connect.js");
  mocks.reader.mockImplementationOnce(deps =>
    connectWhatsApp({ ...deps, readerBuilt: () => false, hasCargo: () => false }));
  const { io, screen } = terminal();
  expect(await runCli(["whatsapp", "enable"], io)).toBe(1);
  expect(screen.text).toContain("Install Rust from https://rustup.rs. Run warden whatsapp enable again.");
  expect(screen.text).not.toContain("warden setup");
});

it.each([cancel, "\x1b"])("cancels the integration picker with %j", async key => {
  const { io, screen } = terminal(choose(key));
  expect(await runCli(["connect"], io)).toBe(130);
  expect(screen.raw).toBe(false);
  expect(screen.written).toContain("\x1b[?25h");
  expect(screen.listenerCount("data")).toBe(0);
  expect(mocks.google).not.toHaveBeenCalled();
});

it("does not print an untrusted error from a source", async () => {
  const { io, screen } = terminal(choose(down, enter));
  mocks.granola.mockRejectedValueOnce(new Error("\x1b[2Jprivate error\u202e"));
  expect(await runCli(["connect"], io)).toBe(1);
  expect(io.err).toHaveBeenCalledWith("Could not connect. Run warden doctor granola for details.");
  expect(screen.text).not.toContain("private error");
});

it("returns the setup cancellation code at a WhatsApp prompt", async () => {
  const { io, screen } = terminal(choose(up, enter), { see: "Full Disk Access", keys: [cancel] });
  mocks.reader.mockImplementationOnce(async ({ prompter }) => {
    await prompter.confirm({ message: "Full Disk Access", initial: true });
    throw new Error("Expected cancellation");
  });
  expect(await runCli(["connect"], io)).toBe(130);
  expect(screen.raw).toBe(false);
  expect(screen.listenerCount("data")).toBe(0);
});

it("asks again after an empty paste without displaying the callback", async () => {
  const { io, screen } = terminal(choose(down, enter),
    { see: "Paste the address", keys: [enter] }, { see: "Enter a value", keys: ["private-callback", enter] });
  mocks.granola.mockImplementationOnce(async (_action, _args, ctx) => {
    expect(await ctx.io.prompt!("Paste the address: ")).toBe("private-callback");
    return 0;
  });
  expect(await runCli(["connect"], io)).toBe(0);
  expect(screen.written).not.toContain("private-callback");
  expect(screen.left).toEqual([]);
});

it.each([
  "No sign-in arrived in 5 minutes.", "No sign-in arrived in time. Run warden granola connect again.",
  "Invalid account ID.", "The pasted address does not match the callback address.", "Invalid sign-in callback.",
  "Google refused the sign-in.",
])("reports the local problem %s", async message => {
  const { io } = terminal();
  mocks.google.mockRejectedValueOnce(new Error(message));
  expect(await runCli(["connect", "google"], io)).toBe(1);
  expect(io.err).toHaveBeenCalledWith(message);
});

it("shows the disconnect command for an existing Google account ID", async () => {
  const { io } = terminal();
  mocks.google.mockRejectedValueOnce(new Error('Account "work-2" exists. Run warden google disconnect work-2 first.'));
  expect(await runCli(["connect", "google", "alex@example.com", "--id", "work-2"], io)).toBe(1);
  expect(io.err).toHaveBeenCalledWith("This account ID already exists. Run warden google disconnect work-2 first.");
});

it.each(["stored", "changed"])("reports a wrong Google account without either address when nothing was %s", async result => {
  const { io } = terminal();
  mocks.google.mockRejectedValueOnce(new Error(`You signed in as other@example.com, not alex@example.com. Nothing was ${result}.`));
  expect(await runCli(["connect", "google"], io)).toBe(1);
  expect(io.err).toHaveBeenCalledWith("You signed in with the wrong Google account. Try again with the requested account.");
});

it.each(["stored", "changed"])("warns when Google revocation fails after a wrong account sign-in (%s)", async result => {
  const { io } = terminal();
  const refusal = new Error(`You signed in as other@example.com, not alex@example.com. Nothing was ${result}.`);
  mocks.google.mockRejectedValueOnce(new TokenRefusalError(refusal, new RevocationError("Private provider details")));
  expect(await runCli(["connect", "google"], io)).toBe(1);
  expect(vi.mocked(io.err).mock.calls).toEqual([
    ["You signed in with the wrong Google account. The new Google grant may still be active. Check Warden's access in that account."],
  ]);
});

it.each([
  'Account "work" exists. Run warden google disconnect other first.',
  'Account "bad;id" exists. Run warden google disconnect bad;id first.',
  "Google refused the sign-in. Private provider details",
  "You signed in as other@example.com, not alex@example.com. Nothing was stored. Private details",
])("hides unrecognized Google errors (%#)", async message => {
  const { io } = terminal();
  mocks.google.mockRejectedValueOnce(new Error(message));
  expect(await runCli(["connect", "google"], io)).toBe(1);
  expect(vi.mocked(io.err).mock.calls).toEqual([["Could not connect. Run warden doctor google for details."]]);
});

it("reports an unknown flag without the rest of the diagnostic", async () => {
  const { io } = terminal();
  mocks.google.mockRejectedValueOnce(Object.assign(new Error("Unknown option '--test'. private"), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" }));
  expect(await runCli(["connect", "google", "--test"], io)).toBe(1);
  expect(io.err).toHaveBeenCalledWith("Unknown option --test.");
});
