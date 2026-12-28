/** warden superlist connect, check and disconnect. */
import { parseArgs } from "node:util";
import type { App } from "../app.js";
import { loadConfig } from "../config.js";
import { connectSuperlist } from "../superlist/connect.js";
import { SuperlistVault } from "../superlist/credentials.js";
import { SUPERLIST_ALLOWLIST } from "../superlist/mapping.js";
import { paths } from "../setup/paths.js";
import { compareFingerprint, fingerprintTools, UpstreamMcp } from "../upstream/mcp.js";
import { manualChange, toolChangeEntry } from "../upstream/trust.js";
import { RuleChanges } from "../web/rule-changes.js";
import { browserOpener, pasteDeps, TOOL_SET_HINT, UNKNOWN, type Command } from "./shared.js";

/** Close each open Superlist request, so its stored task text goes now and not at its expiry. */
function closeRequests(owner: App["owner"]): number {
  let closed = 0;
  const each = (requests: ReturnType<App["owner"]["list"]>, close: (id: string) => void) => {
    for (const request of requests) {
      if (!request.items.some((item) => item.resource.startsWith("superlist:"))) continue;
      // Another surface can answer the same request first. Then it is closed already, or it expires.
      try { close(request.id); closed += 1; } catch { /* Nothing to close. */ }
    }
  };
  each(owner.list(), (id) => owner.decide(id, "deny"));
  each(owner.approved(), (id) => owner.withdraw(id));
  return closed;
}

export const superlist: Command = async (sub, rest, { io, openManaged }) => {
  if (!["check", "connect", "disconnect"].includes(sub ?? "")) return UNKNOWN;
  if (sub === "connect" && rest.some((a) => a !== "--paste")) return UNKNOWN;
  if (sub === "disconnect" && rest.length) return UNKNOWN;
  const config = loadConfig();
  const vault = new SuperlistVault(paths.upstreamDir("superlist"), Date.now, io.fetch);
  if (sub === "connect") {
    await connectSuperlist({ mcpUrl: config.superlist.mcp_url, vault, fetchImpl: io.fetch, openUrl: browserOpener(io), out: io.out,
      ...pasteDeps(config, rest.includes("--paste"), io) });
    io.out("Connected Superlist. The superlist_* tools are on. Each new task asks you, unless a rule allows that exact list or the inbox.");
    io.out(TOOL_SET_HINT);
    return 0;
  }
  if (sub === "disconnect") {
    const { app } = openManaged();
    // The rules go first. If a later step fails, no Allow rule is left for a new connection.
    const rules = new RuleChanges(app.db, app.rules, app.audit).removeAllows("superlist:");
    const requests = closeRequests(app.owner);
    vault.remove();
    io.out(`Superlist credentials deleted. Allow rules removed: ${rules}. Open requests closed: ${requests}. Your Deny and Ask rules stay.`);
    io.out("Superlist access tokens expire on their own. To end access now, remove Warden in your Superlist settings.");
    io.out(TOOL_SET_HINT);
    return 0;
  }
  const { values } = parseArgs({ args: rest, options: { accept: { type: "boolean" } } });
  const credentials = vault.load();
  if (!credentials) throw new Error("Superlist is not connected. Run warden superlist connect.");
  if (credentials.resource !== config.superlist.mcp_url) throw new Error("Superlist was connected at another address. Run warden superlist connect.");
  const upstream = new UpstreamMcp({ url: config.superlist.mcp_url, allowlist: SUPERLIST_ALLOWLIST, fetchImpl: io.fetch,
    bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
  const tools = await upstream.listTools();
  const current = fingerprintTools(tools);
  const { blocked } = compareFingerprint(credentials.fingerprint, current, SUPERLIST_ALLOWLIST);
  const hidden = tools.map((t) => t.name).filter((name) => !SUPERLIST_ALLOWLIST.includes(name));
  const missing = SUPERLIST_ALLOWLIST.filter((name) => !(name in current.tools));
  // Tool names come from Superlist. Never print a control character to the terminal.
  const plain = (names: readonly string[]) => names.join(", ").replace(/[^\x20-\x7e]/g, "?");
  if (hidden.length) io.out(`Not offered to agents: ${plain(hidden)}`);
  if (missing.length) io.err(`Superlist no longer offers: ${plain(missing)}`);
  if (!blocked.length && credentials.fingerprint) { io.out("Superlist tools match the pinned list."); return 0; }
  if (blocked.length) io.err(`Changed since the pin: ${plain(blocked)}`);
  if (!values.accept) { io.err("Run warden superlist check --accept to pin the current tools."); return 1; }
  // audit the manual accept first. If the entry cannot be written, the old pin stays.
  openManaged().app.audit.append(toolChangeEntry(manualChange("superlist", credentials.fingerprint, current, SUPERLIST_ALLOWLIST, upstream.url), new Date().toISOString()));
  vault.pin(current);
  io.out("Pinned the current Superlist tools.");
  io.out(TOOL_SET_HINT);
  return 0;
};
