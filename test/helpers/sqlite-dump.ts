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

/**
 * Each place where one of the markers occurs: "table.column: marker", case-insensitive, because addresses are
 * normalized. A place with more than one copy (in more rows, or more than once in one value) says so:
 * "table.column: marker (3 copies)". So an expected place cannot hide extra copies (review round 1, section 5).
 */
export function hits(cells: Cell[], markers: Record<string, string>): string[] {
  const counts = new Map<string, number>();
  for (const cell of cells) {
    const value = cell.value.toLowerCase();
    for (const [label, marker] of Object.entries(markers)) {
      const copies = value.split(marker.toLowerCase()).length - 1;
      if (copies) counts.set(`${cell.table}.${cell.column}: ${label}`, (counts.get(`${cell.table}.${cell.column}: ${label}`) ?? 0) + copies);
    }
  }
  return [...counts].map(([place, n]) => n === 1 ? place : `${place} (${n} copies)`).sort();
}
