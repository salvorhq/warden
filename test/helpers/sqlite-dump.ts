/**
 * Every row of every table of one SQLite database, for the no-storage tests. The tables come from sqlite_master, so a
 * table that a later migration adds is covered with no change here.
 */
import type { SqlDatabase } from "../../src/ports/sql.js";

export interface Cell { table: string; column: string; value: string }

export function dumpAll(db: SqlDatabase): Cell[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
  const cells: Cell[] = [];
  for (const { name } of tables) {
    const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      for (const [column, raw] of Object.entries(row)) {
        if (raw === null || raw === undefined) continue;
        // Bytes as text and as base64, so a canary inside a blob is found too.
        const value = Buffer.isBuffer(raw) ? `${raw.toString("utf8")} ${raw.toString("base64")}` : String(raw);
        cells.push({ table: name, column, value });
      }
    }
  }
  return cells;
}

/** The tables that a dump read, for a guard that the walk covered the real schema. */
export function tablesOf(db: SqlDatabase): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
}

/** Each place where one of the markers occurs: "table.column: marker". Case-insensitive, because addresses are normalized. */
export function hits(cells: Cell[], markers: Record<string, string>): string[] {
  const out: string[] = [];
  for (const cell of cells) {
    const value = cell.value.toLowerCase();
    for (const [label, marker] of Object.entries(markers)) if (value.includes(marker.toLowerCase())) out.push(`${cell.table}.${cell.column}: ${label}`);
  }
  return [...new Set(out)].sort();
}
