/** warden approval: the requests that wait for the owner. */
import { renderApprovals } from "./list-views.js";
import { parseArgs } from "node:util";
import { CALENDAR_REQUEST_ITEM } from "../messages/types.js";
import { UNKNOWN, type Command } from "./shared.js";

export const approval: Command = async (sub, rest, { io, openManaged }) => {
  if (!["allow", "deny", "list", "show"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "list" && !rest.length) {
    const requests = app.owner.list();
    if (io.ui?.rich) {
      for (const line of renderApprovals(io.ui, requests)) io.out(line);
      return 0;
    }
    for (const request of requests) io.out(JSON.stringify(request));
    if (!requests.length) io.out("No request awaits owner approval.");
    return 0;
  }
  if (sub === "show" && rest.length === 1) {
    const request = app.owner.show(rest[0]!);
    io.out(JSON.stringify(request, null, 2));
    if (request.operation) io.out(request.items.some((i) => i.resource === CALENDAR_REQUEST_ITEM)
      ? "Read the question above in full. Use allow or deny for this one calendar request." : "Use allow or deny for one response to this message query.");
    return 0;
  }
  if (sub && ["allow", "deny"].includes(sub)) {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { resource: { type: "string" } } });
    if (positionals.length !== 1) throw new Error("Give one request ID.");
    const decision = sub === "allow" ? "allow_once" : "deny";
    const result = app.owner.decide(positionals[0]!, decision, values.resource);
    io.out(`Decision saved for ${result.changed} item(s). Denied: ${result.denied}. The client can call check_request.`);
    return 0;
  }
  return UNKNOWN;
};
