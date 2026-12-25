import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import type { InStream } from "../../src/cli/prompts.js";

/** One answer of the owner: the text of the question, then the keys. */
export interface Answer { see: string; keys: string[] }

/**
 * A terminal with a person at the keyboard. Each answer waits until its question is on the screen.
 * The screen keeps everything that was written. raw shows whether raw mode is on now.
 */
export class FakeTerminal extends EventEmitter {
  isTTY = true;
  columns = 80;
  raw = false;
  written = "";
  private from = 0;
  private readonly answers: Answer[];
  private waiting = false;
  constructor(answers: readonly Answer[], private readonly keyDelayMs?: (key: string, next: string) => number) { super(); this.answers = answers.map((a) => ({ see: a.see, keys: [...a.keys] })); }
  get input(): InStream { return this as unknown as InStream; }
  get text(): string { return stripVTControlCharacters(this.written); }
  get left(): Answer[] { return this.answers; }
  write(chunk: string): boolean { this.written += chunk; this.answer(); return true; }
  setRawMode(on: boolean): void { this.raw = on; }
  pause(): void {}
  resume(): void { this.answer(); }
  private answer(): void {
    setImmediate(() => {
      const next = this.answers[0];
      if (!next || this.waiting || !this.listenerCount("data")) return;
      const at = this.text.indexOf(next.see, this.from);
      if (at < 0) return;
      const key = next.keys.shift();
      if (!next.keys.length) { this.answers.shift(); this.from = this.text.length; }
      const nextKey = this.answers[0]?.keys[0];
      const delay = key && nextKey && this.keyDelayMs?.(key, nextKey);
      if (delay) {
        this.waiting = true;
        setTimeout(() => { this.waiting = false; this.answer(); }, delay);
      }
      if (key === KEY.eof) this.emit("end");
      else if (key !== undefined) this.emit("data", key);
    });
  }
}

export const KEY = { up: "\x1b[A", down: "\x1b[B", enter: "\r", space: " ", cancel: "\x03", back: "\x7f", /** The input ends: no key, but the end event. */ eof: "<eof>" } as const;
