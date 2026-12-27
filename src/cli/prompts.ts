/**
 * The questions of a command: text and password.
 *
 * On a terminal with raw mode and colors, a question is live and Enter confirms. Without raw mode, or with colors off (NO_COLOR,
 * TERM=dumb), the same question prints once and reads one line, so it writes no escape code.
 * The input stream and the Ui are given, so a test can play both parts.
 */
import { StringDecoder } from "node:string_decoder";
import { cells, clip, rail, type Ui } from "./ui.js";

export type InStream = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown };

/** Ctrl-C or Ctrl-D at a question. */
export class CancelledError extends Error {
  constructor() { super("Setup stopped."); this.name = "CancelledError"; }
}

interface Question { message: string; hint?: string; signal?: AbortSignal }
export interface TextQuestion extends Question {
  /** Enter on an empty line takes this. */
  initial?: string;
  /** What an empty answer means, such as "add it later". */
  empty?: string;
  required?: boolean;
  /** Filter untrusted input for display only. */
  display?: (value: string) => string;
  /** The reason why the answer cannot be used, or nothing. */
  validate?: (value: string) => string | undefined;
}

type Key = "escape" | "enter" | "back" | "eof" | "cancel" | "clear" | "other" | { char: string };

const KEYS: Readonly<Record<string, Key>> = Object.freeze({
  "\x1b": "escape", "\r": "enter", "\n": "enter", "\x7f": "back", "\b": "back", "\x03": "cancel", "\x04": "eof", "\x15": "clear",
});

const partialEscape = /^\x1b(?:[\[O][0-?]*[ -/]*)?$/;

/** The first key in a buffer, and what is left. */
function nextKey(buffer: string): { key: Key; rest: string } {
  const sequence = /^\x1b[\[O][0-?]*[ -/]*[@-~]?/.exec(buffer)?.[0] ?? String.fromCodePoint(buffer.codePointAt(0)!);
  const key = KEYS[sequence] ?? (sequence >= " " ? { char: sequence } : "other");
  return { key, rest: buffer.slice(sequence.length) };
}

export class Prompter {
  private buffer = "";
  private ended = false;
  /** The input broke. No more answers can come. */
  private failure?: Error;
  private readonly decoder = new StringDecoder("utf8");
  private readonly rail;

  /** Guided CLI commands cancel on Escape or EOF. Setup keeps its original defaults. */
  constructor(private readonly input: InStream, private readonly ui: Ui, private readonly guided = false) { this.rail = rail(ui); }

  /** True when the input ended, so no more answers can come. */
  get finished(): boolean { return this.ended; }
  private get canRaw(): boolean { return Boolean(this.input.isTTY && this.input.setRawMode); }
  private get live(): boolean { return this.canRaw && this.ui.animate; }

  private append(chunk: string | Buffer): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
  }

  /** Wait for more input. False at the end of the input. */
  private more(signal?: AbortSignal, timeoutMs?: number): Promise<boolean> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (act: () => void) => {
        clearTimeout(timer);
        this.input.off("data", onData); this.input.off("end", onEnd); this.input.off("close", onEnd); this.input.off("error", onError); signal?.removeEventListener("abort", onAbort);
        this.input.pause();
        act();
      };
      const onData = (chunk: string | Buffer) => { this.append(chunk); done(() => resolve(true)); };
      const onEnd = () => { this.ended = true; done(() => resolve(false)); };
      const onError = (error: Error) => { this.failure = error; done(() => reject(error)); };
      const onAbort = () => done(() => reject(new Error("aborted")));
      if (signal?.aborted) return reject(new Error("aborted"));
      this.input.on("data", onData); this.input.once("end", onEnd); this.input.once("close", onEnd); this.input.once("error", onError); signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs) timer = setTimeout(() => done(() => resolve(false)), timeoutMs);
      this.input.resume();
    });
  }

  /** Allow a split arrow sequence to arrive before treating its first byte as Escape. */
  private async readKey(signal?: AbortSignal): Promise<Key> {
    while (!this.buffer) if (!await this.more(signal)) return "eof";
    while (partialEscape.test(this.buffer)) {
      // Only a bare Escape is ambiguous. A CSI or SS3 prefix still needs its final byte.
      if (await this.more(signal, this.buffer === "\x1b" ? 90 : undefined)) continue;
      const bare = this.buffer === "\x1b";
      this.buffer = "";
      return bare ? "escape" : "other";
    }
    const { key, rest } = nextKey(this.buffer);
    this.buffer = rest;
    return key;
  }

  /** One line of a pipe or a cooked terminal. null at the end of the input. */
  private async line(signal?: AbortSignal): Promise<string | null> {
    for (;;) {
      const at = this.buffer.indexOf("\n");
      if (this.guided && /[\x03\x04\x1b]/.test(at < 0 ? this.buffer : this.buffer.slice(0, at))) throw new CancelledError();
      if (at >= 0) {
        const line = this.buffer.slice(0, at).replace(/\r$/, "");
        this.buffer = this.buffer.slice(at + 1);
        return line;
      }
      if (await this.more(signal)) continue;
      if (this.guided) throw new CancelledError();
      const last = this.buffer;
      this.buffer = "";
      return last || null;
    }
  }

  private print(lines: string[]): void { this.ui.write(lines.join("\n") + "\n"); }
  private answered(message: string, answer: string): string[] {
    const shown = this.guided ? clip(answer, this.ui.width - 3, this.ui.glyphs.more) : answer;
    return [...this.rail.step("done", message), ...this.rail.text(shown)];
  }

  /**
   * Raw mode for one question. It goes off before anything else is written: an output stream that fails must never leave a terminal
   * that hides what the owner types. It also goes off when the process exits or gets a signal during the question.
   * after is what the terminal needs last: the cursor, or the end of the line.
   */
  private async raw<T>(after: string, body: () => Promise<T>): Promise<T> {
    const { input, ui } = this;
    let on = false;
    const restore = () => {
      if (!on) return;
      on = false;
      try { if (this.canRaw) input.setRawMode!(false); }
      finally { try { ui.write(after); } catch { /* the output is gone, and raw mode is off */ } }
    };
    const quietly = () => { try { restore(); } catch { /* the terminal is gone */ } };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const onSignal = (signal: NodeJS.Signals) => {
      quietly();
      for (const s of signals) process.off(s, onSignal);
      // A listener stops the default action of a signal. Without another listener, give the signal its action back.
      if (!process.listenerCount(signal)) process.kill(process.pid, signal);
    };
    // Between two reads nothing else listens, and an error event without a listener ends the process.
    const onError = (error: Error) => { this.failure = error; };
    input.on("error", onError);
    process.once("exit", quietly);
    for (const s of signals) process.on(s, onSignal);
    try {
      on = true;
      if (this.canRaw) input.setRawMode!(true);
      return await body();
    } finally {
      try { restore(); }
      finally {
        input.off("error", onError);
        process.off("exit", quietly);
        for (const s of signals) process.off(s, onSignal);
      }
    }
  }

  /** Run one live question. key() returns a result when the question ends. The frame is erased, and the answer takes its place. */
  private async run<T>(q: Question, frame: () => string[], key: (key: Key) => { value: T; shown: string } | undefined): Promise<T> {
    const { ui } = this;
    this.print([this.rail.bar]);
    // Keys typed before the question showed must not answer it.
    this.buffer = "";
    let drawn = 0;
    const erase = () => { if (drawn) ui.write(`\x1b[${drawn}A\x1b[J`); drawn = 0; };
    const draw = () => { const lines = frame(); erase(); this.print(lines); drawn = lines.reduce((n, l) => n + Math.max(1, Math.ceil(cells(l) / ui.columns)), 0); };
    return this.raw("\x1b[?25h", async () => {
      try {
        ui.write("\x1b[?25l");
        draw();
        for (;;) {
          if (!this.buffer && !await this.more(q.signal)) throw new CancelledError();
          while (this.buffer) {
            const pressed = await this.readKey(q.signal);
            if (pressed === "cancel" || pressed === "eof" || (this.guided && pressed === "escape")) throw new CancelledError();
            const result = key(pressed);
            if (result) { erase(); this.print(this.answered(q.message, result.shown)); return result.value; }
          }
          draw();
        }
      } catch (error) {
        try {
          erase();
          // An aborted question got its answer elsewhere, such as from the browser. Only Ctrl-C leaves a mark.
          if (error instanceof CancelledError) this.print(this.rail.step("warn", q.message));
        } catch { /* the output is gone. The first error says why. */ }
        throw error;
      }
    });
  }

  private head(q: Question, extra: string[] = []): string[] {
    return [...this.rail.step("active", q.message), ...(q.hint ? this.rail.text(q.hint) : []), ...extra];
  }
  private foot(text: string): string { return `${this.ui.tone("gold", this.ui.glyphs.end)}  ${this.ui.tone("dim", text)}`; }

  text(q: TextQuestion): Promise<string> { return this.typed(q, false); }
  /** The input shows as dots. It is never written to the screen. */
  password(q: TextQuestion): Promise<string> { return this.typed(q, true); }

  private async typed(q: TextQuestion, secret: boolean): Promise<string> {
    const { ui } = this;
    const fallback = q.initial ?? "";
    const display = q.display ?? ((s: string) => s);
    const shown = (value: string) => !value ? q.empty ?? "no answer" : secret ? `${ui.glyphs.mask.repeat(8)} (hidden)` : display(value);
    if (!this.live) return this.typedLine(q, secret, fallback, shown);
    let value = "";
    let problem = "";
    return this.run(q, () => {
      const room = Math.max(8, ui.width - 7);
      const full = secret ? ui.glyphs.mask.repeat(cells(value)) : display(value);
      // Keep the start of an ID visible. Setup shows the end of a pasted address.
      const tail = this.guided ? clip(full, room, ui.glyphs.more) : cells(full) > room ? ui.glyphs.more + [...full].slice(-(room - 3)).join("") : full;
      const field = value ? tail + ui.tone("gold", "_") : ui.tone("gold", "_") + ui.tone("dim", clip(fallback || q.empty || "", room, ui.glyphs.more));
      return [...this.head(q), this.rail.raw(`${ui.tone("gold", ui.glyphs.cursor)} ${field}`),
        ...(problem ? this.rail.text(problem, (s) => ui.tone("warn", s)) : []), this.foot(fallback ? "enter accepts the default" : "enter confirms")];
    }, (key) => {
      if (key === "enter") {
        const answer = value.trim() || fallback;
        problem = !answer && q.required ? "Enter a value." : (answer && q.validate?.(answer)) || "";
        return problem ? undefined : { value: answer, shown: shown(answer) };
      }
      if (key === "back") value = [...value].slice(0, -1).join("");
      else if (key === "clear") value = "";
      else if (typeof key === "object") value += key.char;
      problem = "";
      return undefined;
    });
  }

  private async typedLine(q: TextQuestion, secret: boolean, fallback: string, shown: (value: string) => string): Promise<string> {
    const { ui } = this;
    this.print([this.rail.bar, ...this.head(q)]);
    for (;;) {
      const note = fallback ? `[${fallback}] ` : q.empty ? `[${q.empty}] ` : "";
      ui.write(this.rail.raw(`${note}${ui.glyphs.cursor} `));
      const line = secret && this.canRaw ? await this.hiddenLine(q.signal) : await this.line(q.signal);
      const answer = line?.trim() || (secret && line === null ? "" : fallback);
      if (!this.input.isTTY) ui.write(`${secret ? "" : answer}\n`);
      // The end of the input is no answer: a secret stays empty, and another question takes its default.
      if (line === null) return answer;
      const problem = answer ? q.validate?.(answer) : q.required ? "Enter a value." : undefined;
      if (!problem) { if (secret && answer) this.print(this.rail.text(shown(answer))); return answer; }
      this.print(this.rail.text(problem));
    }
  }

  /** Raw mode without a redraw: nothing that is typed shows, and no escape code is written. null at the end of the input. */
  private hiddenLine(signal?: AbortSignal): Promise<string | null> {
    let value = "";
    return this.raw("\n", async () => {
      for (;;) {
        if (!this.buffer && !await this.more(signal)) return null;
        const key = await this.readKey(signal);
        if (key === "cancel" || key === "eof" || (this.guided && key === "escape")) throw new CancelledError();
        if (key === "enter") return value;
        if (key === "back") value = [...value].slice(0, -1).join("");
        else if (key === "clear") value = "";
        else if (typeof key === "object") value += key.char;
      }
    });
  }

  close(): void { this.input.pause(); }
}
