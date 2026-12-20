import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import { parse } from "yaml";
import type { ResourceMeta, Source } from "./types.js";

interface Row {
  key: string;
  uri: string;
  description: string;
  sensitivity: ResourceMeta["sensitivity"];
  value: string | null;
}

const toMeta = (r: Row): ResourceMeta => ({
  key: r.key,
  uri: r.uri,
  description: r.description,
  sensitivity: r.sensitivity,
});

export class VaultSource implements Source {
  constructor(private readonly db: SqlDatabase) {}

  /** Insert catalog entries that do not exist yet. Never touches values. */
  seed(catalog: ResourceMeta[]): number {
    const stmt = statement(this.db,
      "INSERT OR IGNORE INTO resources (key, uri, description, sensitivity, value) VALUES (?, ?, ?, ?, NULL)",
    );
    let added = 0;
    this.db.transaction(() => {
      for (const r of catalog) added += stmt.run(r.key, r.uri, r.description, r.sensitivity).changes;
    })();
    return added;
  }

  list(): ResourceMeta[] {
    return (statement(this.db, "SELECT * FROM resources WHERE value IS NOT NULL ORDER BY key").all() as Row[]).map(toMeta);
  }

  all(): Array<ResourceMeta & { hasValue: boolean }> {
    return (statement(this.db, "SELECT * FROM resources ORDER BY key").all() as Row[]).map((r) => ({
      ...toMeta(r),
      hasValue: r.value !== null,
    }));
  }

  getMeta(uriOrKey: string): ResourceMeta | undefined {
    const row = statement(this.db, "SELECT * FROM resources WHERE key = ? OR uri = ?").get(uriOrKey, uriOrKey) as
      | Row
      | undefined;
    return row ? toMeta(row) : undefined;
  }

  async read(uri: string): Promise<unknown | undefined> {
    const row = statement(this.db, "SELECT value FROM resources WHERE uri = ?").get(uri) as
      | { value: string | null }
      | undefined;
    return row?.value == null ? undefined : JSON.parse(row.value);
  }

  set(key: string, value: unknown): void {
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error("The value must be JSON data");
    const res = statement(this.db, "UPDATE resources SET value = ? WHERE key = ?").run(json, key);
    if (res.changes === 0) throw new Error(`Unknown resource key: ${key}`);
  }

  clear(key: string): void {
    const res = statement(this.db, "UPDATE resources SET value = NULL WHERE key = ?").run(key);
    if (res.changes === 0) throw new Error(`Unknown resource key: ${key}`);
  }

  /** YAML map of key → value. All keys are checked before any write. */
  importYaml(text: string): number {
    const data = parse(text) as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Import file must be a YAML map");
    const unknown = Object.keys(data).filter((k) => this.getMeta(k)?.key !== k);
    if (unknown.length) throw new Error(`Unknown resource keys: ${unknown.join(", ")}`);
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(data)) this.set(k, v);
    })();
    return Object.keys(data).length;
  }
}

/** CLI values: JSON only for arrays/objects, so IDs and dates stay text. */
export function parseCliValue(raw: string): unknown {
  const t = raw.trim();
  if (t.startsWith("[") || t.startsWith("{")) return JSON.parse(t);
  return raw;
}
