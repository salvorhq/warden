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
