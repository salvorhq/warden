/** warden audit verify and tail: the hash-chained audit log. */
import { parseArgs } from "node:util";
import { UNKNOWN, type Command } from "./shared.js";
import { renderAuditTail, renderAuditVerify } from "./detail-views.js";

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
  if (sub === "tail") {
    // Keep the original count error for negative numbers and other invalid arguments.
    const { values, positionals } = rest.includes("--json")
      ? parseArgs({ args: rest, strict: false, allowPositionals: true, options: { json: { type: "boolean" } } })
      : { values: { json: false }, positionals: rest };
    const count = Number(positionals[0] ?? 20);
    if (Object.keys(values).some(key => key !== "json") || positionals.length > 1 || !Number.isSafeInteger(count) || count < 1 || count > 10000) {
      throw new Error("The count must be an integer from 1 to 10000.");
    }
    const entries = app.audit.tail(count);
    if (io.ui?.tty && !values.json) {
      for (const line of renderAuditTail(io.ui, entries)) io.out(line);
    } else {
      for (const t of entries) io.out(JSON.stringify({ seq: t.seq, ...t.entry }));
    }
    return 0;
  }
  return UNKNOWN;
};
