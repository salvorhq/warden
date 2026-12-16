/** warden rule list. The owner changes rules in the web app. */
import { UNKNOWN, type Command } from "./shared.js";

export const rule: Command = async (sub, rest, { io, openManaged }) => {
  if (!["list"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "list" && !rest.length) {
    for (const r of app.rules.list())
      io.out(`${r.id}\t${r.source}\t${r.agent}\t${r.resource}\t${r.operation}\t${r.decision}\t${r.created_by_request ?? ""}`);
    return 0;
  }
  return UNKNOWN;
};
