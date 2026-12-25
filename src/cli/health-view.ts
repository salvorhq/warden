/** warden doctor for a person: a count, two groups, a glyph and a status word per row and the fix under each problem. */
import { STATUS_TEXT, type Health } from "../doctor.js";
import { cells, clean, isCommand, pad, wrap, type Tone, type Ui } from "./ui.js";

export type HealthCounts = Record<Health["status"], number>;

export function countHealth(rows: readonly Health[]): HealthCounts {
  const counts: HealthCounts = { ok: 0, info: 0, warn: 0, fail: 0 };
  for (const r of rows) counts[r.status]++;
  return counts;
}

export function worst(rows: readonly Health[]): "ok" | "warn" | "fail" {
  const { fail, warn } = countHealth(rows);
  return fail ? "fail" : warn ? "warn" : "ok";
}

const toneOf = (status: Health["status"]): Tone => status === "info" ? "dim" : status;

/** "7 ok · 3 attention · 1 failed". A count of zero is left out, except ok. */
export function healthCounts(ui: Ui, rows: readonly Health[]): string {
  const n = countHealth(rows);
  return [ui.tone("ok", `${n.ok} ok`), n.warn ? ui.tone("warn", `${n.warn} attention`) : "", n.fail ? ui.tone("fail", `${n.fail} failed`) : "",
    n.info ? ui.tone("dim", `${n.info} not available`) : ""].filter(Boolean).join(ui.tone("dim", ` ${ui.glyphs.dot} `));
}

const SERVICE = /^(warden|linger)$/;

/** One check: the glyph, the status word, the name, the detail, and the fix on its own line. */
export function healthRow(ui: Ui, r: Health, column: number, width = ui.width): string[] {
  const tone = toneOf(r.status);
  const room = Math.max(24, width - column - 12);
  const gap = " ".repeat(column + 11);
  const name = pad(clean(r.source), column);
  const details = wrap(clean(r.detail), room).map((l) => r.status === "info" ? ui.tone("dim", l) : l);
  const lines = details.map((l, i) => i ? gap + l : `  ${ui.tone(tone, `${ui.glyphs[r.status]} ${STATUS_TEXT[r.status]}`)} ${r.status === "info" ? ui.tone("dim", name) : ui.bold(name)}  ${l}`);
  if (r.fix) {
    const fix = clean(r.fix);
    const arrow = ui.tone(tone, ui.glyphs.arrow);
    const available = width - gap.length - cells(arrow) - 1;
    const parts = wrap(fix, available);
    if (isCommand(fix) && !fix.includes("\n") && parts.length <= 2) {
      const indent = " ".repeat(cells(arrow) + 1);
      lines.push(...parts.map((part, i) => gap + (i ? indent : arrow + " ") + ui.tone("goldLight", part)));
    } else {
      const command = ui.tone("goldLight", "warden doctor --fix");
      const summary = fix.includes("Full Disk Access") ? "Full Disk Access steps" : "Fix steps";
      const label = cells(summary + arrow + command) + 4 <= width ? summary : "Steps";
      const hint = `${label} ${arrow} ${command}`;
      lines.push(" ".repeat(Math.max(2, Math.min(gap.length, width - cells(hint)))) + hint);
    }
  }
  return lines;
}

/** Show the full instructions, including steps that do not fit under a check. */
export function renderFixGuide(ui: Ui, rows: readonly Health[]): string[] {
  const fixes = rows.filter(r => r.status !== "ok" && r.fix);
  if (!fixes.length) return ["No checks need a fix."];
  const lines = ["", "  " + ui.bold(ui.tone("gold", "warden doctor --fix"))];
  for (const row of fixes) {
    const badge = ui.tone(toneOf(row.status), `${ui.glyphs[row.status]} ${STATUS_TEXT[row.status]}`);
    const fix = clean(row.fix!);
    lines.push("", `  ${badge} ${ui.bold(clean(row.source))}`,
      ...wrap(clean(row.detail), ui.width - 4).map(line => "    " + line),
      ...wrap(fix, ui.width - 4).map(line => "    " + (isCommand(fix) ? ui.tone("goldLight", line) : line)));
  }
  return [...lines, ""];
}

/** The label column for a list of checks. */
export const healthColumn = (rows: readonly Health[]): number => Math.max(8, ...rows.map((r) => cells(clean(r.source))));

export function renderHealth(ui: Ui, rows: readonly Health[], o: { version?: string } = {}): string[] {
  const { fail, warn } = countHealth(rows);
  const column = healthColumn(rows);
  const lines = ["", `  ${ui.bold(ui.tone("gold", "warden doctor"))}${o.version ? `  ${ui.tone("dim", `v${o.version}`)}` : ""}`, `  ${healthCounts(ui, rows)}`];
  for (const [title, group] of [["Service & System", rows.filter((r) => SERVICE.test(r.source))], ["Integrations", rows.filter((r) => !SERVICE.test(r.source))]] as const) {
    if (group.length) lines.push("", `  ${ui.tone("gold", title)}`, ...group.flatMap((r) => healthRow(ui, r, column)));
  }
  const end = fail ? "Run the fix under each problem, then run warden doctor again." : warn ? "No check failed. The rows marked warn show what you can add or fix." : "All is well.";
  lines.push("", ...wrap(end, ui.width - 2).map((l) => `  ${ui.tone("dim", l)}`), "");
  return lines;
}
