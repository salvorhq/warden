/**
 * The terminal parts of a prompt: colors, glyphs, word wrap and the guide rail.
 *
 * Every function takes a Ui value and returns lines, so a test can render any width and any color level.
 * The level decides how many colors a terminal gets. 0 means that no escape code is written at all, also no cursor movement.
 */
import { stripVTControlCharacters } from "node:util";

/** 0: no escape codes. 1: 16 colors. 2: 256 colors. 3: 24-bit color. */
export type ColorLevel = 0 | 1 | 2 | 3;

/** The part of a terminal stream that the kit needs. process.stdout fits. */
export interface OutStream {
  write(chunk: string): unknown;
  isTTY?: boolean;
  columns?: number;
}

type Env = Record<string, string | undefined>;

/** The Salvor palette. Each tone has a 24-bit, a 256-color and a 16-color form. */
const TONES = Object.freeze({
  gold: ["38;2;212;162;89", "38;5;179", "33"],
  ok: ["38;2;127;176;135", "38;5;108", "32"],
  warn: ["38;2;229;169;60", "38;5;214", "93"],
  dim: ["38;2;138;141;150", "38;5;245", "90"],
  rail: ["38;2;84;87;96", "38;5;240", "90"],
} as const);
export type Tone = keyof typeof TONES;

const UNICODE = Object.freeze({ active: "◆", done: "◇", stepWarn: "▲", rail: "│", end: "└", cursor: "❯", mask: "•", more: "…" });
const ASCII: Glyphs = Object.freeze({ active: "*", done: "o", stepWarn: "!", rail: "|", end: "+", cursor: ">", mask: "*", more: "..." });
export type Glyphs = { readonly [K in keyof typeof UNICODE]: string };

export interface Ui {
  readonly level: ColorLevel;
  /** Escape codes that move the cursor are allowed: a real terminal with colors on. */
  readonly animate: boolean;
  readonly glyphs: Glyphs;
  /** The text width now: the terminal width, but never more than MAX_WIDTH. */
  readonly width: number;
  /** The full terminal width now. */
  readonly columns: number;
  write(text: string): void;
  tone(tone: Tone, text: string): string;
  bold(text: string): string;
}

export const DEFAULT_WIDTH = 80;
/** Longer lines are hard to read, so a wide terminal does not get them. */
export const MAX_WIDTH = 96;

/**
 * NO_COLOR and TERM=dumb always win. FORCE_COLOR turns colors on for a pipe: 1 (or true) takes the best level that COLORTERM and
 * TERM promise, 2 and 3 select a level, 0 turns colors off.
 */
export function colorLevel(env: Env, isTTY: boolean): ColorLevel {
  if (env.NO_COLOR || env.TERM === "dumb") return 0;
  const force = env.FORCE_COLOR?.trim().toLowerCase();
  if (force === "0" || force === "false") return 0;
  if (force === "2") return 2;
  if (force === "3") return 3;
  if (force === undefined && !isTTY) return 0;
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? "")) return 3;
  return /256(color)?$/i.test(env.TERM ?? "") ? 2 : 1;
}

/** The Linux text console and a C locale cannot show the glyphs. */
function unicodeOk(env: Env): boolean {
  if (env.TERM === "dumb" || env.TERM === "linux") return false;
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  return !/^(C|POSIX)$/i.test(locale) && (!locale.includes(".") || /\.utf-?8(?:@|$)/i.test(locale));
}

export function createUi(o: { stream: OutStream; env?: Env; columns?: number }): Ui {
  const { stream, env = process.env } = o;
  const isTTY = stream.isTTY === true;
  const level = colorLevel(env, isTTY);
  const columns = () => {
    const n = o.columns ?? stream.columns;
    return n && n > 0 ? n : DEFAULT_WIDTH;
  };
  return {
    level,
    animate: isTTY && level > 0,
    glyphs: unicodeOk(env) ? UNICODE : ASCII,
    get columns() { return columns(); },
    get width() { return Math.min(columns(), MAX_WIDTH); },
    write: (text) => { stream.write(text); },
    tone: (tone, text) => level === 0 || !text ? text : `\x1b[${TONES[tone][3 - level]}m${text}\x1b[39m`,
    bold: (text) => level === 0 || !text ? text : `\x1b[1m${text}\x1b[22m`,
  };
}

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u;

/** The number of terminal cells of a text. Escape codes and combining marks take none. CJK and emoji take two. */
export function cells(text: string): number {
  let n = 0;
  for (const char of stripVTControlCharacters(text)) n += /\p{M}|\u200d/u.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
  return n;
}

/**
 * Wrap plain text at spaces. A word or a URL never breaks: one that is wider than the line gets its own line and sticks out.
 * Style the result, not the input. A newline in the text starts a new line.
 */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (!line) line = word;
      else if (cells(line) + 1 + cells(word) <= width) line += ` ${word}`;
      else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines;
}

/** Cut a text to a width, with a mark at the end. For one-line prompts only: a cut value is not for copying. */
export function clip(text: string, width: number, more = "…"): string {
  if (cells(text) <= width) return text;
  let out = "";
  for (const char of text) {
    if (cells(out + char) + cells(more) > width) break;
    out += char;
  }
  return out + more;
}

export type StepMark = "active" | "done" | "warn";
const STEP: Readonly<Record<StepMark, [keyof Glyphs, Tone]>> = Object.freeze({
  active: ["active", "gold"], done: ["done", "ok"], warn: ["stepWarn", "warn"],
});

/** The guide rail of a prompt: one marker per step and a quiet line that joins them. Each function returns lines. */
export function rail(ui: Ui) {
  const g = ui.glyphs;
  const bar = ui.tone("rail", g.rail);
  const bodyWidth = () => Math.max(20, ui.width - 3);
  /** Text beside the rail. */
  const text = (value: string, style: (s: string) => string = (s) => ui.tone("dim", s)) => wrap(value, bodyWidth()).map((l) => l ? `${bar}  ${style(l)}` : bar);
  return {
    bar,
    text,
    /** A line that is already styled and fits. */
    raw: (line: string) => line ? `${bar}  ${line}` : bar,
    step: (mark: StepMark, title: string, detail = "") => {
      const [glyph, tone] = STEP[mark];
      const [first = "", ...more] = wrap(title, bodyWidth());
      const inline = detail && cells(title) + 2 + cells(detail) <= bodyWidth();
      return [`${ui.tone(tone, g[glyph])}  ${ui.bold(first)}${inline ? `  ${ui.tone("dim", detail)}` : ""}`,
        ...more.map((l) => `${bar}  ${ui.bold(l)}`), ...(detail && !inline ? text(detail) : [])];
    },
  };
}
