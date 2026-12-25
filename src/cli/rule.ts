/** warden rule list. The owner changes rules in the web app. */
import { renderRules } from "./list-views.js";
import { UNKNOWN, type Command } from "./shared.js";

export const rule: Command = async (sub, rest, { io, openManaged }) => {
  if (!["list"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "list" && !rest.length) {
    const rules = app.rules.list();
    if (io.ui?.rich) {
      for (const line of renderRules(io.ui, rules)) io.out(line);
      return 0;
    }
    for (const r of rules)
      io.out(`${r.id}\t${r.source}\t${r.agent}\t${r.resource}\t${r.operation}\t${r.decision}\t${r.created_by_request ?? ""}`);
    return 0;
  }
  return UNKNOWN;
};
