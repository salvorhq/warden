/** warden doctor for a person: a count, two groups, a badge per row and the fix under each problem. */
import type { Health } from "../doctor.js";
import { cells, clean, iconOnly, isCommand, pad, statusBadge, wrap, type Ui } from "./ui.js";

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

/** "7 ok · 3 attention · 1 failed". A count of zero is left out, except ok. */
export function healthCounts(ui: Ui, rows: readonly Health[]): string {
  return healthCountLines(ui, countHealth(rows), Infinity)[0];
}

function healthCountLines(ui: Ui, n: HealthCounts, width: number): [string, ...string[]] {
  const lines: [string, ...string[]] = [ui.tone("ok", `${n.ok} ok`)];
  const fields = [n.warn ? ui.tone("warn", `${n.warn} attention`) : "", n.fail ? ui.tone("fail", `${n.fail} failed`) : "",
    n.info ? ui.tone("dim", `${n.info} not available`) : ""].filter(Boolean);
  const separator = ui.tone("dim", ` ${ui.glyphs.dot} `);
  for (const field of fields) {
    const combined = lines.at(-1) + separator + field;
    if (cells(combined) > width) lines.push(field);
    else lines[lines.length - 1] = combined;
  }
  return lines;
}

const SERVICE = /^(warden|linger|purpose-check)$/;

/** One check: the badge, the name, the detail, and the fix on its own line. */
export function healthRow(ui: Ui, r: Health, column: number, width = ui.width): string[] {
  const { prefix, indent, tone } = statusBadge(ui, r.status);
  const compact = iconOnly(ui);
  // If a long source leaves too little room, put details below the names for every row.
  const stacked = compact && width - indent.length - column - 2 < 16;
  const gap = indent + " ".repeat(stacked ? 2 : column + 2);
  // Preserve the original wrap points in the labeled layout.
  const room = compact ? width - gap.length : Math.max(24, width - gap.length - 1);
  const name = (s: string) => r.status === "info" ? ui.tone("dim", s) : ui.bold(s);
  const source = clean(r.source);
  const lines = stacked ? wrap(source, width - indent.length).map((s, i) => (i ? indent : prefix) + name(s)) : [];
  const first = stacked ? gap : prefix + name(pad(source, column)) + "  ";
  const details = wrap(clean(r.detail), room);
  lines.push(...details.map((l, i) => (i ? gap : first) + (r.status === "info" ? ui.tone("dim", l) : l)));
  if (r.fix) {
    const fix = clean(r.fix);
    const arrow = ui.tone(tone, ui.glyphs.arrow);
    const available = width - gap.length - cells(arrow) - 1;
    const continuation = " ".repeat(cells(arrow) + 1);
    const commandLines = (parts: string[]) => parts.map((part, i) =>
      gap + (i ? continuation : arrow + " ") + ui.tone("goldLight", part));
    const parts = wrap(fix, available);
    if (isCommand(fix) && !fix.includes("\n") && parts.length <= 2) {
      lines.push(...commandLines(parts));
    } else {
      const command = "warden doctor --fix";
      const summary = fix.includes("Full Disk Access") ? "Full Disk Access steps" : "Fix steps";
      const label = cells(summary + arrow + command) + 4 <= width ? summary : "Steps";
      const hint = `${label} ${arrow} ${ui.tone("goldLight", command)}`;
      if (compact && cells(hint) > room && cells(command) <= available) {
        lines.push(...wrap(summary, room).map(line => gap + line));
        lines.push(...commandLines([command]));
      } else {
        lines.push(" ".repeat(Math.max(2, Math.min(gap.length, width - cells(hint)))) + hint);
      }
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
    const { prefix, indent } = statusBadge(ui, row.status);
    const fix = clean(row.fix!);
    const compact = iconOnly(ui);
    const names = compact ? wrap(clean(row.source), ui.width - indent.length) : [clean(row.source)];
    lines.push("", ...names.map((name, i) => (i ? indent : prefix) + ui.bold(name)),
      ...wrap(clean(row.detail), ui.width - 4).map(line => "    " + line),
      ...wrap(fix, ui.width - 4).map(line => "    " + (isCommand(fix) ? ui.tone("goldLight", line) : line)));
  }
  return [...lines, ""];
}

/** The label column for a list of checks. */
export const healthColumn = (rows: readonly Health[]): number => Math.max(8, ...rows.map((r) => cells(clean(r.source))));

export function renderHealth(ui: Ui, rows: readonly Health[], o: { version?: string } = {}): string[] {
  const counts = countHealth(rows);
  const { fail, warn } = counts;
  const column = healthColumn(rows);
  const countLines = healthCountLines(ui, counts, iconOnly(ui) ? ui.width - 2 : Infinity);
  const lines = ["", `  ${ui.bold(ui.tone("gold", "warden doctor"))}${o.version ? `  ${ui.tone("dim", `v${o.version}`)}` : ""}`,
    ...countLines.map(line => "  " + line)];
  for (const [title, group] of [["Service & System", rows.filter((r) => SERVICE.test(r.source))], ["Integrations", rows.filter((r) => !SERVICE.test(r.source))]] as const) {
    if (group.length) lines.push("", `  ${ui.tone("gold", title)}`, ...group.flatMap((r) => healthRow(ui, r, column)));
  }
  const end = fail ? "Run the fix under each problem, then run warden doctor again."
    : warn ? `No check failed. The rows marked ${iconOnly(ui) ? ui.glyphs.warn : "warn"} show what you can add or fix.`
    : "All is well.";
  lines.push("", ...wrap(end, ui.width - 2).map((l) => `  ${ui.tone("dim", l)}`), "");
  return lines;
}
