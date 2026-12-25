/**
 * How setup shows its work. The flow in interactive.ts is the same for both views:
 *   - plainView writes the numbered lines ("[3/5] ... done") for a pipe, CI and scripts. Those lines stay as they were.
 *   - richView draws the guide rail, one quiet line per step and a card at the end, for a person at a terminal.
 */
import { card, clean, isCommand, rail, spinner, type CardRow, type Spinner, type Ui } from "../cli/ui.js";
import type { Health } from "../doctor.js";
import { healthColumn, healthCounts, healthRow, worst } from "../cli/health-view.js";
import type { ConfigPart } from "./agent-config.js";
import { progress } from "./plan.js";

export type TaskState = "done" | "already done" | "skipped" | "failed";
export interface Task { end(state: TaskState, notes?: string[], detail?: string): void }

export interface SetupView {
  readonly rich: boolean;
  /** One of the numbered steps. title names the result ("Data folder") and doing names the work ("Setting up your data folder"). */
  task(step: number, doing: string, title: string): Task;
  /** A line outside a step. */
  say(line: string): void;
  notes(lines: string[]): void;
}

export function plainView(out: (line: string) => void): SetupView {
  const notes = (lines: string[]) => { for (const line of lines) out(`      ${line}`); };
  return {
    rich: false,
    task: (step, doing) => ({ end: (state, extra = []) => { out(`${progress(step, doing)} ${state}`); notes(extra); } }),
    say: (line) => out(line ? `  ${line}` : ""),
    notes,
  };
}

export interface RichView extends SetupView {
  readonly rich: true;
  readonly ui: Ui;
  intro(version: string): void;
  step(mark: "done" | "warn" | "fail" | "active", title: string, detail?: string): void;
  /** Text without the rail, so a copy holds only the text. */
  copy(lines: string[]): void;
  card(title: string, rows: readonly (CardRow | string | null)[]): void;
  section(title: string): void;
  config(title: string, parts: ConfigPart[]): void;
  /** Results of doctor under a step, without the ones that have nothing to do. */
  health(rows: readonly Health[]): void;
  healthCounts(rows: readonly Health[]): string;
  busy(text: string): Spinner;
  outro(line: string): void;
}

const MARK: Readonly<Record<TaskState, "done" | "fail">> = Object.freeze({ done: "done", "already done": "done", skipped: "done", failed: "fail" });

export function richView(ui: Ui): RichView {
  const r = rail(ui);
  const print = (lines: string[]) => ui.write(lines.join("\n") + "\n");
  const notes = (lines: string[]) => print(lines.flatMap((l) => r.text(clean(l), (s) => isCommand(l) ? ui.tone("goldLight", s) : ui.tone("dim", s))));
  const view: RichView = {
    rich: true,
    ui,
    intro: (version) => print(["", ...r.intro("warden setup", version && `v${version}`)]),
    task: (_step, doing, title) => {
      print([r.bar]);
      const busy = spinner(ui, `${doing}...`);
      return { end: (state, extra = [], detail) => { busy.stop(); print(r.step(MARK[state], title, detail && state !== "failed" ? detail : state)); if (extra.length) notes(extra); } };
    },
    step: (mark, title, detail) => print([r.bar, ...r.step(mark, title, detail)]),
    say: (line) => { if (line) notes([line]); else print([r.bar]); },
    notes,
    copy: (lines) => print(["", ...lines, ""]),
    card: (title, rows) => print([r.bar, ...card(ui, title, rows)]),
    section: (title) => print([r.section(title)]),
    config: (title, parts) => {
      print([r.bar, r.section(title)]);
      for (const part of parts) if ("say" in part) print(r.text(part.say)); else view.copy(part.copy);
    },
    health: (rows) => {
      const column = healthColumn(rows);
      print(rows.flatMap((row) => healthRow(ui, row, column, ui.width - 1)).map((l) => r.bar + l));
    },
    healthCounts: (rows) => worst(rows) === "ok" ? `${rows.length} ok` : healthCounts(ui, rows),
    busy: (text) => spinner(ui, text),
    outro: (line) => print([r.bar, ...r.outro(line), ""]),
  };
  return view;
}
