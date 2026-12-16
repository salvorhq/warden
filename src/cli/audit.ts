/** warden audit verify and tail: the hash-chained audit log. */
import { UNKNOWN, type Command } from "./shared.js";

export const audit: Command = async (sub, rest, { io, openManaged }) => {
  if (!["tail", "verify"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "verify") {
    const v = app.audit.verify();
    io.out(v.ok ? "ok: the audit chain is intact" : `BROKEN at entry ${v.brokenAt}`);
    return v.ok ? 0 : 2;
  }
  if (sub === "tail") {
    const count = Number(rest[0] ?? 20);
    if (rest.length > 1 || !Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error("The count must be an integer from 1 to 10000.");
    for (const t of app.audit.tail(count)) io.out(JSON.stringify({ seq: t.seq, ...t.entry }));
    return 0;
  }
  return UNKNOWN;
};
