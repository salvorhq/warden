/**
 * The questions of the wizard: text, password, confirm, select and multiselect.
 *
 * On a terminal with raw mode and colors, a question is live: arrows move, space selects, Enter confirms. Without raw mode, or with
 * colors off (NO_COLOR, TERM=dumb), the same question prints once with numbers and reads one line, so it writes no escape code.
 * The input stream and the Ui are given, so a test can play both parts.
 */
import { StringDecoder } from "node:string_decoder";
import { cells, clip, pad, rail, type Ui } from "./ui.js";

export type InStream = NodeJS.ReadableStream & { readonly readableLength?: number; isTTY?: boolean; setRawMode?: (on: boolean) => unknown };

/** Ctrl-C or Ctrl-D at a question. */
export class CancelledError extends Error {
  constructor() { super("Setup stopped."); this.name = "CancelledError"; }
}

export interface Option<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
  /** Shown, but cannot be selected. The hint says why. */
  disabled?: boolean;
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

type Key = "pageUp" | "pageDown" | "paste" | "escape" | "up" | "down" | "enter" | "back" | "eof" | "cancel" | "clear" | "other" | { char: string };

const KEYS: Readonly<Record<string, Key>> = Object.freeze({
  "\x1b[5~": "pageUp", "\x1b[6~": "pageDown", "\x1b[200~": "paste",
  "\x1b": "escape", "\r": "enter", "\n": "enter", "\x7f": "back", "\b": "back", "\x03": "cancel", "\x04": "eof", "\x15": "clear",
  "\x10": "up", "\x0e": "down",
});

const partialEscape = /^\x1b(?:[\[O][0-?]*[ -/]*)?$/;
const pasteEnd = "\x1b[201~";
const quietMs = 150;

/** The first key in a buffer, and what is left. */
function nextKey(buffer: string): { key: Key; rest: string } {
  const sequence = /^\x1b[\[O][0-?]*[ -/]*[@-~]?/.exec(buffer)?.[0] ?? String.fromCodePoint(buffer.codePointAt(0)!);
  const arrow = /^\x1b[\[O][0-9;]*([AB])$/.exec(sequence);
  const key = arrow ? (arrow[1] === "A" ? "up" : "down")
    : KEYS[sequence] ?? (sequence >= " " ? { char: sequence } : "other");
  return { key, rest: buffer.slice(sequence.length) };
}

export class Prompter {
  private buffer = "";
  private lastInputAt = -Infinity;
  private isolatedChunk = false;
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
    const now = performance.now();
    // Measure arrival times before decoding. A bare Escape can take 90 ms to recognize.
    this.isolatedChunk = chunk.length === 1 && now - this.lastInputAt >= quietMs;
    this.lastInputAt = now;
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
  private async raw<T>(after: string, body: () => Promise<T>, interrupt?: () => void): Promise<T> {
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
      interrupt?.();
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

  /** Discard a paste even when its end marker spans multiple reads. */
  private async skipPaste(signal: AbortSignal): Promise<void> {
    let end: number;
    while ((end = this.buffer.indexOf(pasteEnd)) < 0) {
      this.buffer = this.buffer.slice(1 - pasteEnd.length);
      if (!await this.more(signal)) { this.buffer = ""; return; }
    }
    this.buffer = this.buffer.slice(end + pasteEnd.length);
  }

  /** A new view cannot accept keys queued for the previous view. Keep paste boundaries intact. */
  private async flushKeys(signal: AbortSignal): Promise<"cancel" | "escape" | undefined> {
    const { input } = this;
    while (input.readableLength) {
      const chunk = input.read();
      if (chunk === null) break;
      this.append(chunk);
    }
    while (this.buffer) {
      const start = this.buffer.search(/[\x03\x1b]/);
      if (start < 0) { this.buffer = ""; break; }
      this.buffer = this.buffer.slice(start);
      const key = await this.readKey(signal);
      if (key === "cancel" || (key === "escape" && !this.buffer)) return key;
      if (key === "paste") await this.skipPaste(signal);
    }
  }

  /** A continuous picker shares the prompt decoder, signal handlers and terminal cleanup. */
  async keyLoop(frame: () => string[], needsIsolation: (char: string) => boolean,
    handle: (key: Key, isolated: boolean) => "quit" | "flush" | "continue"): Promise<number> {
    const { ui } = this;
    const stop = new AbortController();
    const after = ui.animate ? "\x1b[?2004l\x1b[?1049l\x1b[?25h" : "";
    const draw = () => {
      const lines = frame().slice(0, ui.rows);
      // A newline at the bottom of the alternate screen scrolls the first line away.
      if (ui.animate) ui.write("\x1b[2J\x1b[H" + lines.join("\n"));
      else this.print(lines);
    };
    const run = async () => {
      const unsubscribe = ui.onResize(() => {
        try { draw(); } catch (error) { stop.abort(error); }
      });
      try {
        if (ui.animate) ui.write("\x1b[?1049h\x1b[?25l\x1b[?2004h");
        while (!stop.signal.aborted) {
          draw();
          // A redraw does not make keys left in the decoder or the input stream fresh.
          const fresh = !this.buffer && !this.input.readableLength;
          const key = await this.readKey(stop.signal);
          if (key === "eof") return 0;
          if (key === "cancel") return 130;
          if (key === "paste") { await this.skipPaste(stop.signal); continue; }
          const guarded = typeof key === "object" && needsIsolation(key.char);
          let isolated = fresh && this.isolatedChunk && !this.buffer && !this.input.readableLength;
          // A terminal can deliver a paste in separate reads, even one byte at a time.
          if (guarded && isolated) {
            isolated = !await this.more(stop.signal, quietMs);
            if (this.ended) return 0;
          }
          const result = handle(key, isolated);
          if (result === "quit") return 0;
          if (result === "flush") {
            do {
              const interrupt = await this.flushKeys(stop.signal);
              if (interrupt === "cancel") return 130;
              if (interrupt === "escape") {
                if (handle(interrupt, false) === "quit") return 0;
                break;
              }
            } while (guarded && !isolated && await this.more(stop.signal, quietMs));
          }
        }
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      } finally { unsubscribe(); }
      if (stop.signal.reason instanceof CancelledError) return 130;
      throw stop.signal.reason;
    };
    return this.raw(after, run, () => stop.abort(new CancelledError()));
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

  /** Enter takes the default. The end of the input is no answer, so it is never a yes: a yes can allow Warden to save a secret. */
  async confirm(q: Question & { initial: boolean; yes?: string; no?: string }): Promise<boolean> {
    if (this.live) {
      return await this.select({ ...q, initial: q.initial ? "yes" : "no", options: [{ value: "yes", label: q.yes ?? "Yes" }, { value: "no", label: q.no ?? "No" }] }) === "yes";
    }
    this.print([this.rail.bar, ...this.head(q)]);
    for (;;) {
      this.ui.write(this.rail.raw(`${q.initial ? "[Y/n]" : "[y/N]"} ${this.ui.glyphs.cursor} `));
      const line = await this.line(q.signal);
      const answer = (line ?? "").trim().toLowerCase();
      if (!this.input.isTTY || line === null) this.ui.write(`${answer}\n`);
      if (line === null) return false;
      if (!answer) return q.initial;
      if (/^(y|yes)$/.test(answer)) return true;
      if (/^(n|no)$/.test(answer)) return false;
      this.print(this.rail.text("Please answer y or n."));
    }
  }

  private optionRow(option: Option, column: number, mark: string, at: boolean): string {
    const { ui } = this;
    const lead = at ? `${ui.tone("gold", ui.glyphs.cursor)} ` : "  ";
    const room = ui.width - 3 - 2 - cells(mark) - 1 - column - 2;
    const label = pad(option.label, column);
    const hint = option.hint && room > 8 ? `  ${ui.tone("dim", clip(option.hint, room, ui.glyphs.more))}` : "";
    return this.rail.raw(`${lead}${mark} ${option.disabled ? ui.tone("dim", label) : at ? ui.bold(label) : label}${hint}`);
  }

  async select<T extends string>(q: Question & { options: readonly Option<T>[]; initial?: T }): Promise<T> {
    const { ui } = this;
    const column = Math.max(...q.options.map((o) => cells(o.label)));
    let at = Math.max(0, q.options.findIndex((o) => o.value === q.initial && !o.disabled));
    if (!this.live) {
      const [picked] = await this.numbered(q, [q.options[at]!.value], 1);
      return picked!;
    }
    return this.run(q, () => [...this.head(q),
      ...q.options.map((o, i) => this.optionRow(o, column, i === at ? ui.tone("gold", ui.glyphs.radioOn) : ui.tone("dim", ui.glyphs.radioOff), i === at)),
      this.foot(`${ui.glyphs.keys} move ${ui.glyphs.dot} enter confirms`)],
    (key) => {
      at = this.move(q.options, at, key);
      return key === "enter" ? { value: q.options[at]!.value, shown: q.options[at]!.label } : undefined;
    });
  }

  /** Enter without a selection means none. */
  async multiselect<T extends string>(q: Question & { options: readonly Option<T>[]; initial?: readonly T[] }): Promise<T[]> {
    const { ui } = this;
    const usable = q.options.filter((o) => !o.disabled);
    const picked = new Set<T>(usable.filter((o) => q.initial?.includes(o.value)).map((o) => o.value));
    if (!usable.length) return [];
    if (!this.live) return this.numbered(q, [...picked]);
    const column = Math.max(...q.options.map((o) => cells(o.label)));
    let at = q.options.findIndex((o) => !o.disabled);
    return this.run(q, () => [...this.head(q),
      ...q.options.map((o, i) => this.optionRow(o, column,
        o.disabled ? ui.tone("dim", pad(ui.glyphs.info, cells(ui.glyphs.unchecked))) : picked.has(o.value) ? ui.tone("gold", ui.glyphs.checked) : ui.tone("dim", ui.glyphs.unchecked), i === at)),
      this.foot([`${ui.glyphs.keys} move`, "space selects", "a all", picked.size ? "enter confirms" : "enter skips"].join(` ${ui.glyphs.dot} `))],
    (key) => {
      at = this.move(q.options, at, key);
      if (typeof key === "object") {
        const { value } = q.options[at]!;
        if (key.char === " ") { if (!picked.delete(value)) picked.add(value); }
        else if (key.char === "a") { const all = picked.size === usable.length; for (const o of usable) if (all) picked.delete(o.value); else picked.add(o.value); }
      }
      if (key !== "enter") return undefined;
      const chosen = q.options.filter((o) => picked.has(o.value));
      return { value: chosen.map((o) => o.value), shown: chosen.map((o) => o.label).join(", ") || "None" };
    });
  }

  private move(options: readonly Option[], at: number, key: Key): number {
    const char = typeof key === "object" ? key.char : "";
    const step = key === "up" || char === "k" ? -1 : key === "down" || char === "j" ? 1 : 0;
    if (!step) return at;
    for (let i = at + step, n = options.length; ; i += step) {
      const next = ((i % n) + n) % n;
      if (!options[next]!.disabled || next === at) return next;
    }
  }

  /** The list with numbers, for a terminal without raw mode. An empty line takes the default. */
  private async numbered<T extends string>(q: Question & { options: readonly Option<T>[] }, initial: readonly T[], only?: 1): Promise<T[]> {
    const column = Math.max(...q.options.map((o) => cells(o.label)));
    this.print([this.rail.bar, ...this.head(q), ...q.options.map((o, i) => this.rail.raw(`${o.disabled ? " -" : `${String(i + 1).padStart(2)}`}  ${pad(o.label, o.hint ? column : 0)}${o.hint ? `  ${clip(o.hint, Math.max(8, this.ui.width - column - 9), this.ui.glyphs.more)}` : ""}`))]);
    const numberOf = (value: T) => String(q.options.findIndex((o) => o.value === value) + 1);
    for (;;) {
      this.ui.write(this.rail.raw(`${only ? "Number" : "Numbers, or 0 for none"} [${initial.map(numberOf).join(",") || "0"}] ${this.ui.glyphs.cursor} `));
      const line = await this.line(q.signal);
      const words = (line ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean);
      if (!this.input.isTTY) this.ui.write(`${words.join(",")}\n`);
      if (!words.length) return [...initial];
      if (!only && words.length === 1 && ["0", "none"].includes(words[0]!)) return [];
      const found = words.map((w) => q.options.find((o, i) => !o.disabled && (o.value === w || String(i + 1) === w)));
      if (found.every((o) => o) && (!only || found.length === 1)) return q.options.filter((o) => found.includes(o)).map((o) => o.value);
      this.print(this.rail.text(only ? "Give one number from the list." : "Give numbers from the list, such as 1,3."));
    }
  }

  close(): void { this.input.pause(); }
}
