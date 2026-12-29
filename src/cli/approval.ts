/** warden approval: the requests that wait for the owner. */
import { pickApproval } from "./approve-interactive.js";
import { terminal } from "./interactive.js";
import { renderApprovals } from "./list-views.js";
import { renderApprovalDetail, renderApprovalDecision } from "./detail-views.js";
import { parseArgs } from "node:util";
import { BEEPER_REQUEST_ITEM } from "../beeper/uri.js";
import { CALENDAR_REQUEST_ITEM, GMAIL_REQUEST_ITEM } from "../messages/types.js";
import { UNKNOWN, type Command } from "./shared.js";

export const approval: Command = async (sub, rest, { io, openManaged }) => {
  if (sub === undefined) {
    const tty = terminal(io);
    return tty ? pickApproval(tty, openManaged().app.owner) : UNKNOWN;
  }
  if (!["allow", "deny", "list", "show"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "list" && !rest.length) {
    const requests = app.owner.list();
    if (io.ui?.tty) {
      for (const line of renderApprovals(io.ui, requests)) io.out(line);
      return 0;
    }
    for (const request of requests) io.out(JSON.stringify(request));
    if (!requests.length) io.out("No request awaits owner approval.");
    return 0;
  }
  if (sub === "show") {
    const { values, positionals } = rest.includes("--json")
      ? parseArgs({ args: rest, allowPositionals: true, options: { json: { type: "boolean" } } })
      : { values: { json: false }, positionals: rest };
    if (positionals.length !== 1) return UNKNOWN;
    const request = app.owner.show(positionals[0]!);
    if (io.ui?.tty && !values.json) {
      for (const line of renderApprovalDetail(io.ui, request)) io.out(line);
      return 0;
    }
    io.out(JSON.stringify(request, null, 2));
    // A Gmail request that is answered or finished needs no answer.
    const closed = request.items.some((i) => i.resource === GMAIL_REQUEST_ITEM) && !request.items.some((i) => i.state === "pending");
    if (!values.json && request.operation && !closed) io.out(request.items.some((i) => i.resource === BEEPER_REQUEST_ITEM)
      ? "Read the request above in full. Use allow or deny for this one Beeper request."
      : request.items.some((i) => i.resource === CALENDAR_REQUEST_ITEM)
      ? "Read the question above in full. Use allow or deny for this one calendar request."
      : request.items.some((i) => i.resource === GMAIL_REQUEST_ITEM) ? "Read the question above in full. Use allow or deny for this one Gmail change." : "Use allow or deny for one response to this message query.");
    return 0;
  }
  if (sub && ["allow", "deny"].includes(sub)) {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { resource: { type: "string" } } });
    if (positionals.length !== 1) throw new Error("Give one request ID.");
    const decision = sub === "allow" ? "allow_once" : "deny";
    const result = app.owner.decide(positionals[0]!, decision, values.resource);
    if (io.ui?.tty) {
      for (const line of renderApprovalDecision(io.ui, { id: positionals[0]!, decision, resource: values.resource, ...result })) io.out(line);
    } else {
      io.out(`Decision saved for ${result.changed} item(s). Denied: ${result.denied}. The client can call check_request.`);
    }
    return 0;
  }
  return UNKNOWN;
};
