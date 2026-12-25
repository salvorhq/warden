/**
 * The Salvor terminal UI kit: colors, glyphs, word wrap, cards, the guide rail and a quiet spinner.
 *
 * Every function takes a Ui value and returns lines, so a test or a preview can render any width and any color level.
 * Three switches decide what a terminal gets:
 *   - level: how many colors. 0 means that no escape code is written at all, also no cursor movement.
 *   - tty: use this for commands that must keep their pipe output stable even with FORCE_COLOR.
 *   - rich: the layout for a person (glyphs, groups, cards), including forced color previews.
 */
import { stripVTControlCharacters } from "node:util";
import { STATUS_TEXT, type Health } from "../doctor.js";

/** 0: no escape codes. 1: 16 colors. 2: 256 colors. 3: 24-bit color. */
export type ColorLevel = 0 | 1 | 2 | 3;

/** The part of a terminal stream that the kit needs. process.stdout fits. */
export interface OutStream {
  write(chunk: string): unknown;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  on?(event: "resize", listener: () => void): unknown;
  off?(event: "resize", listener: () => void): unknown;
}

type Env = Record<string, string | undefined>;

/** The Salvor palette. Each tone has a 24-bit, a 256-color and a 16-color form. */
const TONES = Object.freeze({
  gold: ["38;2;212;162;89", "38;5;179", "33"],
  goldLight: ["38;2;230;190;128", "38;5;222", "93"],
  ok: ["38;2;127;176;135", "38;5;108", "32"],
  warn: ["38;2;229;169;60", "38;5;214", "93"],
  fail: ["38;2;229;96;84", "38;5;167", "31"],
  dim: ["38;2;138;141;150", "38;5;245", "90"],
  rail: ["38;2;84;87;96", "38;5;240", "90"],
} as const);
export type Tone = keyof typeof TONES;

const UNICODE = Object.freeze({
  ok: "✓", warn: "!", fail: "✗", info: "·", active: "◆", done: "◇", stepWarn: "▲", rail: "│", start: "┌", end: "└", tee: "├", line: "─",
  topLeft: "╭", topRight: "╮", bottomLeft: "╰", bottomRight: "╯", cursor: "❯", checked: "◼", unchecked: "◻", radioOn: "●", radioOff: "○",
  arrow: "→", dot: "·", mask: "•", more: "…", keys: "↑/↓", spin: ["◒", "◐", "◓", "◑"],
});
const ASCII: Glyphs = Object.freeze({
  ok: "+", warn: "!", fail: "x", info: "-", active: "*", done: "o", stepWarn: "!", rail: "|", start: "+", end: "+", tee: "+", line: "-",
  topLeft: "+", topRight: "+", bottomLeft: "+", bottomRight: "+", cursor: ">", checked: "[x]", unchecked: "[ ]", radioOn: "(x)", radioOff: "( )",
  arrow: "->", dot: "-", mask: "*", more: "...", keys: "up/down", spin: ["-", "\\", "|", "/"],
});
const PIPE = Object.freeze({ ...UNICODE, arrow: ASCII.arrow });
export type Glyphs = { readonly [K in keyof typeof UNICODE]: K extends "spin" ? readonly string[] : string };

export interface Ui {
  readonly level: ColorLevel;
  /** True only when the stream is a terminal, regardless of FORCE_COLOR. */
  readonly tty: boolean;
  /** The layout for a person, also available for forced color previews. */
  readonly rich: boolean;
  /** Escape codes that move the cursor are allowed: a real terminal with colors on. */
  readonly animate: boolean;
  readonly glyphs: Glyphs;
  /** The text width now: the terminal width, but never more than MAX_WIDTH. */
  readonly width: number;
  /** The full terminal width now. */
  readonly columns: number;
  readonly rows: number;
  onResize(redraw: () => void): () => void;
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
    tty: isTTY,
    rich: isTTY || level > 0,
    animate: isTTY && level > 0,
    glyphs: unicodeOk(env) ? (isTTY ? UNICODE : PIPE) : ASCII,
    get columns() { return columns(); },
    get rows() { return Math.max(1, stream.rows ?? 24); },
    onResize(redraw) {
      stream.on?.("resize", redraw);
      return () => { stream.off?.("resize", redraw); };
    },
    get width() { return Math.min(columns(), MAX_WIDTH); },
    write: (text) => { stream.write(text); },
    tone: (tone, text) => level === 0 || !text ? text : `\x1b[${TONES[tone][3 - level]}m${text}\x1b[39m`,
    bold: (text) => level === 0 || !text ? text : `\x1b[1m${text}\x1b[22m`,
  };
}

/** A Ui for a pipe: no colors and the plain layout. It is the default when a caller gives only an out() function. */
export function plainUi(write: (text: string) => void = () => {}): Ui {
  return createUi({ stream: { write }, env: {} });
}

/** Text from a service or a file, safe to print: no escape codes and no control characters. */
export function clean(text: string): string {
  return stripVTControlCharacters(text).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ");
}

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u;

/** The number of terminal cells of a text. Escape codes and combining marks take none. CJK and emoji take two. */
export function cells(text: string): number {
  let n = 0;
  for (const char of stripVTControlCharacters(text)) n += /\p{M}|\u200d/u.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
  return n;
}

// Keep labels on forced-color pipes and color TTYs with ASCII glyphs. Both glyph sets use "!".
export const iconOnly = (ui: Ui) => ui.tty && ui.level > 0 && ui.glyphs === UNICODE;

export function statusBadge(ui: Ui, status: Health["status"]) {
  const tone: Tone = status === "info" ? "dim" : status;
  const glyph = ui.glyphs[status];
  const label = iconOnly(ui) ? glyph : `${glyph} ${STATUS_TEXT[status]}`;
  const prefix = "  " + ui.tone(tone, label) + " ";
  return { prefix, indent: " ".repeat(cells(prefix)), tone };
}

export const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - cells(text)));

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

/** Color the commands in a sentence: a text that starts with a program name. */
export function isCommand(text: string): boolean {
  return /^(warden|sudo|npm|loginctl|tailscale|codex|claude) \S/.test(text);
}

export interface CardRow { label: string; value: string | string[]; tone?: Tone }

/**
 * A framed card: a title in the top border, then rows with one label column. A card is as wide as the text width, so every card and section line ends in one column.
 * A value that cannot wrap (a long URL) makes the card wider. Past the terminal width that line has no right border.
 */
export function card(ui: Ui, title: string, rows: readonly (CardRow | string | null)[], o: { indent?: string } = {}): string[] {
  const g = ui.glyphs;
  const indent = o.indent ?? "";
  const room = Math.max(20, ui.width - cells(indent) - 4);
  const labels = rows.filter((r): r is CardRow => r !== null && typeof r === "object").map((r) => cells(r.label));
  const column = labels.length ? Math.max(...labels) + 2 : 0;
  const body: string[] = [];
  for (const row of rows) {
    if (row === null) { body.push(""); continue; }
    if (typeof row === "string") { body.push(...wrap(row, room).map((l) => ui.tone("dim", l))); continue; }
    const values = (Array.isArray(row.value) ? row.value : [row.value]).flatMap((v) => wrap(v, room - column));
    values.forEach((value, i) => body.push(ui.tone("dim", pad(i ? "" : row.label, column)) + (row.tone ? ui.tone(row.tone, value) : value)));
  }
  const limit = Math.max(20, ui.columns - cells(indent) - 4);
  const inner = Math.min(limit, Math.max(room, cells(title) + 2, ...body.map(cells)));
  const edge = (s: string) => ui.tone("rail", s);
  const heading = (s: string) => ui.bold(ui.tone("gold", s));
  // On a narrow terminal the title does not fit in the border, so it gets its own lines inside the card.
  const rest = inner - cells(title) - 1;
  if (rest < 0) body.unshift(...wrap(title, inner).map(heading));
  return [
    rest < 0 ? edge(g.topLeft + g.line.repeat(inner + 2) + g.topRight) : `${edge(g.topLeft + g.line)} ${heading(title)} ${edge(g.line.repeat(rest) + g.topRight)}`,
    ...body.map((l) => `${edge(g.rail)} ${cells(l) > inner ? l : `${pad(l, inner)} ${edge(g.rail)}`}`),
    edge(g.bottomLeft + g.line.repeat(inner + 2) + g.bottomRight),
  ].map((l) => indent + l);
}

export type StepMark = "active" | "done" | "warn" | "fail";
const STEP: Readonly<Record<StepMark, [keyof Glyphs, Tone]>> = Object.freeze({
  active: ["active", "gold"], done: ["done", "ok"], warn: ["stepWarn", "warn"], fail: ["fail", "fail"],
});

/** The guide rail of the wizard: one marker per step and a quiet line that joins them. Each function returns lines. */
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
    intro: (title: string, detail: string) => [`${ui.tone("gold", g.start)}  ${ui.bold(ui.tone("gold", title))}${detail ? `  ${ui.tone("dim", detail)}` : ""}`],
    step: (mark: StepMark, title: string, detail = "") => {
      const [glyph, tone] = STEP[mark];
      const [first = "", ...more] = wrap(title, bodyWidth());
      const inline = detail && cells(title) + 2 + cells(detail) <= bodyWidth();
      return [`${ui.tone(tone, g[glyph] as string)}  ${ui.bold(first)}${inline ? `  ${ui.tone("dim", detail)}` : ""}`,
        ...more.map((l) => `${bar}  ${ui.bold(l)}`), ...(detail && !inline ? text(detail) : [])];
    },
    /** A section title inside the rail: "├─ Sources ────". It also closes a copy block. */
    section: (title: string) => {
      const used = title ? cells(title) + 4 : 2;
      return ui.tone("rail", g.tee + g.line) + (title ? ` ${ui.bold(ui.tone("gold", title))} ` : "") + ui.tone("rail", g.line.repeat(Math.max(2, ui.width - used)));
    },
    outro: (line: string) => {
      const [first = "", ...more] = wrap(line, bodyWidth());
      return [`${ui.tone("gold", g.end)}  ${ui.bold(first)}`, ...more.map((l) => `   ${ui.bold(l)}`)];
    },
  };
}
export type Rail = ReturnType<typeof rail>;

export interface Spinner { update(text: string): void; stop(): void }

/**
 * One line that shows work in progress and leaves no trace. On a pipe, or with colors off, it writes nothing: the caller prints the
 * result line in every case. It does not hide the cursor, so Ctrl-C leaves a normal terminal.
 */
export function spinner(ui: Ui, text: string): Spinner {
  if (!ui.animate) return { update: () => {}, stop: () => {} };
  let label = text;
  let frame = 0;
  const draw = () => {
    const mark = ui.glyphs.spin[frame++ % ui.glyphs.spin.length]!;
    ui.write(`\r\x1b[2K${ui.tone("gold", mark)}  ${clip(label, ui.columns - 5, ui.glyphs.more)}`);
  };
  draw();
  const timer = setInterval(draw, 90);
  timer.unref();
  return {
    update: (next) => { label = next; draw(); },
    stop: () => { clearInterval(timer); ui.write("\r\x1b[2K"); },
  };
}
