import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { CancelledError, Prompter, type InStream } from "../src/cli/prompts.js";
import { createUi } from "../src/cli/ui.js";
import { FakeTerminal, KEY, type Answer } from "./helpers/terminal.js";

const COLOR = { COLORTERM: "truecolor", TERM: "xterm-256color" };
const OPTIONS = [
  { value: "google", label: "Google", hint: "Gmail" }, { value: "granola", label: "Granola" },
  { value: "whatsapp", label: "WhatsApp", hint: "macOS only", disabled: true }, { value: "notion", label: "Notion" },
];

function live(answers: Answer[], env: Record<string, string> = COLOR) {
  const terminal = new FakeTerminal(answers);
  return { terminal, prompter: new Prompter(terminal.input, createUi({ stream: terminal, env })) };
}
/** Lines from a pipe: no raw mode. */
function piped(...lines: string[]) {
  let text = "";
  const input = Readable.from([lines.map((l) => `${l}\n`).join("")]) as unknown as InStream;
  return { prompter: new Prompter(input, createUi({ stream: { write: (s) => { text += s; } }, env: {} })), text: () => text };
}

describe("live questions", () => {
  it("selects several options with arrows and space, and skips a disabled one", async () => {
    const { terminal, prompter } = live([{ see: "Sources?", keys: [KEY.space, KEY.down, KEY.down, KEY.space, KEY.enter] }]);
    expect(await prompter.multiselect({ message: "Sources?", options: OPTIONS })).toEqual(["google", "notion"]);
    expect(terminal.raw).toBe(false);
    expect(terminal.written.endsWith("\x1b[?25h")).toBe(true);
    expect(terminal.text).toContain("Google, Notion");
  });
  it("never selects a disabled option, also with a", async () => {
    const { prompter } = live([{ see: "Sources?", keys: ["a", KEY.enter] }]);
    expect(await prompter.multiselect({ message: "Sources?", options: OPTIONS })).toEqual(["google", "granola", "notion"]);
  });
  it("takes none for Enter without a selection, and the start selection when there is one", async () => {
    expect(await live([{ see: "Q", keys: [KEY.enter] }]).prompter.multiselect({ message: "Q", options: OPTIONS })).toEqual([]);
    expect(await live([{ see: "Q", keys: [KEY.enter] }]).prompter.multiselect({ message: "Q", options: OPTIONS, initial: ["granola", "whatsapp"] })).toEqual(["granola"]);
  });
  it("wraps around the ends of a select", async () => {
    expect(await live([{ see: "Q", keys: [KEY.up, KEY.enter] }]).prompter.select({ message: "Q", options: OPTIONS })).toBe("notion");
  });
  it("confirms with the default and with the other answer", async () => {
    expect(await live([{ see: "Q", keys: [KEY.enter] }]).prompter.confirm({ message: "Q", initial: true })).toBe(true);
    expect(await live([{ see: "Q", keys: [KEY.down, KEY.enter] }]).prompter.confirm({ message: "Q", initial: true })).toBe(false);
  });
  it("edits text, takes the default, and asks again after a problem", async () => {
    expect(await live([{ see: "Name", keys: ["Anm", KEY.back, "n", KEY.enter] }]).prompter.text({ message: "Name" })).toBe("Ann");
    expect(await live([{ see: "Name", keys: [KEY.enter] }]).prompter.text({ message: "Name", initial: "Ann" })).toBe("Ann");
    const { terminal, prompter } = live([{ see: "Name", keys: ["x", KEY.enter] }, { see: "Too short", keys: ["yz", KEY.enter] }]);
    expect(await prompter.text({ message: "Name", validate: (v) => v.length < 3 ? "Too short" : undefined })).toBe("xyz");
    expect(terminal.left).toEqual([]);
  });
  it.each([["with colors", COLOR], ["without colors", { NO_COLOR: "1" }]])("never writes a password %s", async (_name, env) => {
    const { terminal, prompter } = live([{ see: "Key", keys: ["s3cret-value", KEY.enter] }], env as Record<string, string>);
    expect(await prompter.password({ message: "Key" })).toBe("s3cret-value");
    expect(terminal.written).not.toMatch(/s3c|value/);
    expect(terminal.raw).toBe(false);
  });
  it("stops on Ctrl-C and gives the terminal back", async () => {
    const { terminal, prompter } = live([{ see: "Q", keys: [KEY.cancel] }]);
    await expect(prompter.select({ message: "Q", options: OPTIONS })).rejects.toBeInstanceOf(CancelledError);
    expect(terminal.raw).toBe(false);
    expect(terminal.written.endsWith("\x1b[?25h")).toBe(true);
  });
  it("ends when the answer comes from elsewhere", async () => {
    const { terminal, prompter } = live([]);
    const stop = new AbortController();
    const asked = prompter.text({ message: "Paste the address", signal: stop.signal });
    setImmediate(() => stop.abort());
    await expect(asked).rejects.toThrow("aborted");
    expect(terminal.raw).toBe(false);
    expect(terminal.listenerCount("data")).toBe(0);
  });
});

describe("raw mode when a stream fails", () => {
  /** The output fails for each chunk that matches. */
  function broken(match: RegExp, answers: Answer[], env: Record<string, string> = COLOR) {
    const { terminal, prompter } = live(answers, env);
    const write = terminal.write.bind(terminal);
    terminal.write = (chunk) => { if (match.test(chunk)) throw new Error("write EPIPE"); return write(chunk); };
    const modes: boolean[] = [];
    const set = terminal.setRawMode.bind(terminal);
    terminal.setRawMode = (on) => { modes.push(on); set(on); };
    return { terminal, prompter, modes };
  }
  const count = () => process.listenerCount("exit") + process.listenerCount("SIGINT") + process.listenerCount("SIGTERM") + process.listenerCount("SIGHUP");

  it("turns raw mode off when hiding the cursor fails", async () => {
    const before = count();
    const { terminal, prompter, modes } = broken(/\?25l/, []);
    await expect(prompter.text({ message: "Q" })).rejects.toThrow("write EPIPE");
    expect(terminal.raw).toBe(false);
    expect(modes.at(-1)).toBe(false);
    expect(count()).toBe(before);
    expect(terminal.listenerCount("error")).toBe(0);
  });
  it("turns raw mode off when restoring the cursor fails, and keeps the answer", async () => {
    const { terminal, prompter } = broken(/\?25h/, [{ see: "Q", keys: ["Ann", KEY.enter] }]);
    expect(await prompter.text({ message: "Q" })).toBe("Ann");
    expect(terminal.raw).toBe(false);
  });
  it("turns raw mode off before it restores the cursor", async () => {
    const { terminal, prompter } = live([{ see: "Q", keys: [KEY.enter] }]);
    const write = terminal.write.bind(terminal);
    let rawAtRestore: boolean | undefined;
    terminal.write = (chunk) => { if (chunk.includes("?25h")) rawAtRestore = terminal.raw; return write(chunk); };
    await prompter.text({ message: "Q" });
    expect(rawAtRestore).toBe(false);
  });
  it("turns raw mode off when every write fails after the question", async () => {
    const { terminal, prompter } = broken(/\x1b\[\d+A|\?25h/, [{ see: "Q", keys: ["A"] }]);
    await expect(prompter.text({ message: "Q" })).rejects.toThrow("write EPIPE");
    expect(terminal.raw).toBe(false);
  });
  it.each([["with colors", COLOR], ["without colors", { NO_COLOR: "1" }]])("turns raw mode off when the input fails %s", async (_name, env) => {
    const { terminal, prompter } = live([], env as Record<string, string>);
    const asked = prompter.password({ message: "Q" });
    setImmediate(() => terminal.emit("error", new Error("read EIO")));
    await expect(asked).rejects.toThrow("read EIO");
    expect(terminal.raw).toBe(false);
    expect(terminal.listenerCount("error")).toBe(0);
    await expect(prompter.text({ message: "Next" })).rejects.toThrow("read EIO");
  });
  it.each(["SIGINT", "SIGTERM"] as const)("turns raw mode off on %s", async (signal) => {
    const { terminal, prompter } = live([]);
    // With another listener, the prompter does not send the signal again, so this process stays.
    const other = () => {};
    process.on(signal, other);
    try {
      const stop = new AbortController();
      const asked = prompter.text({ message: "Q", signal: stop.signal });
      expect(terminal.raw).toBe(true);
      process.emit(signal, signal);
      expect(terminal.raw).toBe(false);
      stop.abort();
      await expect(asked).rejects.toThrow("aborted");
    } finally { process.off(signal, other); }
  });
});

describe("the end of the input", () => {
  it.each([true, false])("is never a yes on confirm() with the default %s", async (initial) => {
    const { terminal, prompter } = live([{ see: "Save it?", keys: [KEY.eof] }], { NO_COLOR: "1" });
    expect(await prompter.confirm({ message: "Save it?", initial })).toBe(false);
    expect(prompter.finished).toBe(true);
    expect(terminal.raw).toBe(false);
  });
  it("is a cancel on a live question", async () => {
    const { terminal, prompter } = live([{ see: "Save it?", keys: [KEY.eof] }]);
    await expect(prompter.confirm({ message: "Save it?", initial: true })).rejects.toBeInstanceOf(CancelledError);
    expect(terminal.raw).toBe(false);
  });
  it("drops a secret that has no Enter, and still takes the default for an empty line", async () => {
    const { prompter } = live([{ see: "Key", keys: ["half", KEY.eof] }], { NO_COLOR: "1" });
    expect(await prompter.password({ message: "Key", initial: "old" })).toBe("");
    expect(await piped("").prompter.confirm({ message: "Q", initial: true })).toBe(true);
  });
});

describe("numbered questions", () => {
  it("writes no escape code with NO_COLOR on a terminal", async () => {
    const { terminal, prompter } = live([{ see: "Sources?", keys: ["1,4\n"] }, { see: "Sure?", keys: ["n\n"] }], { NO_COLOR: "1" });
    expect(await prompter.multiselect({ message: "Sources?", options: OPTIONS })).toEqual(["google", "notion"]);
    expect(await prompter.confirm({ message: "Sure?", initial: true })).toBe(false);
    expect(terminal.written).not.toContain("\x1b");
  });
  it("reads each piped line at its own question, and takes the defaults at the end", async () => {
    const { prompter, text } = piped("granola", "", "Ann");
    expect(await prompter.multiselect({ message: "A", options: OPTIONS })).toEqual(["granola"]);
    expect(await prompter.select({ message: "B", options: OPTIONS, initial: "notion" })).toBe("notion");
    expect(await prompter.text({ message: "C" })).toBe("Ann");
    expect(await prompter.confirm({ message: "D", initial: false })).toBe(false);
    expect(await prompter.multiselect({ message: "E", options: OPTIONS })).toEqual([]);
    expect(prompter.finished).toBe(true);
    expect(text()).not.toContain("\x1b");
  });
  it("asks again for a number that is not in the list or not available", async () => {
    const { prompter, text } = piped("9", "3", "2");
    expect(await prompter.multiselect({ message: "A", options: OPTIONS })).toEqual(["granola"]);
    expect(text().match(/Give numbers from the list/g)).toHaveLength(2);
  });
  it("takes 0 for none", async () => {
    expect(await piped("0").prompter.multiselect({ message: "A", options: OPTIONS, initial: ["google"] })).toEqual([]);
  });
});
