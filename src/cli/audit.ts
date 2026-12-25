/** warden audit verify and tail: the hash-chained audit log. */
import { parseArgs } from "node:util";
import type { AuditRow, SqliteAuditLog } from "../audit.js";
import { UNKNOWN, type Command } from "./shared.js";
import { auditClock, renderAuditRows, renderAuditTail, renderAuditVerify } from "./detail-views.js";

async function follow(log: SqliteAuditLog, entries: AuditRow[], print: (rows: AuditRow[], initial?: boolean) => void): Promise<void> {
  let cursor = entries.at(-1)?.seq ?? 0;
  const { promise, resolve: stop, reject } = Promise.withResolvers<void>();
  const timer = setInterval(() => {
    try {
      const rows = log.after(cursor, 1000);
      if (!rows.length) return;
      print(rows);
      cursor = rows.at(-1)!.seq;
    } catch (error) { reject(error); }
  }, 1000);
  process.stdout.on("error", reject);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    print(entries, true);
    await promise;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EPIPE") throw error;
  } finally {
    clearInterval(timer);
    process.stdout.off("error", reject);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

export const audit: Command = async (sub, rest, { io, openManaged }) => {
  if (!["tail", "verify"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "verify") {
    const v = app.audit.verify();
    if (io.ui?.tty) {
      for (const line of renderAuditVerify(io.ui, v)) io.out(line);
    } else {
      io.out(v.ok ? "ok: the audit chain is intact" : `BROKEN at entry ${v.brokenAt}`);
    }
    return v.ok ? 0 : 2;
  }
  // Treat unknown options like other invalid counts, including negative numbers.
  const options = { json: { type: "boolean" }, utc: { type: "boolean" }, follow: { type: "boolean", short: "f" } } as const;
  const { values, positionals } = rest.some(arg => ["--json", "--utc", "-f", "--follow"].includes(arg))
    ? parseArgs({ args: rest, strict: false, allowPositionals: true, options })
    : { values: {}, positionals: rest };
  const count = Number(positionals[0] ?? 20);
  const invalid = Object.entries(values).some(([key, value]) => !Object.hasOwn(options, key) || value !== true);
  if (invalid || positionals.length > 1 || !Number.isSafeInteger(count) || count < 1 || count > 10000) {
    throw new Error("The count must be an integer from 1 to 10000.");
  }
  const entries = app.audit.tail(count);
  const ui = io.ui?.tty && !values.json ? io.ui : undefined;
  const clock = ui ? auditClock(values.utc ? "UTC" : undefined) : undefined;
  const headerZone = clock?.zone(entries.at(-1)?.entry.ts) ?? "";
  const print = (rows: AuditRow[], initial = false) => {
    if (ui && clock) {
      const lines = initial ? renderAuditTail(ui, rows, clock, headerZone) : renderAuditRows(ui, rows, clock, headerZone);
      for (const line of lines) io.out(line);
    } else {
      for (const t of rows) io.out(JSON.stringify({ seq: t.seq, ...t.entry }));
    }
  };
  if (values.follow) await follow(app.audit, entries, print);
  else print(entries, true);
  return 0;
};
