/** warden granola connect, check and disconnect. */
import { parseArgs } from "node:util";
import { loadConfig } from "../config.js";
import { connectGranola } from "../granola/connect.js";
import { GranolaVault } from "../granola/credentials.js";
import { GRANOLA_ALLOWLIST } from "../granola/types.js";
import { compareFingerprint, fingerprintTools, UpstreamMcp } from "../upstream/mcp.js";
import { manualChange, toolChangeEntry } from "../upstream/trust.js";
import { disconnectIntegration, endedConnection, replaceCredentials } from "../runtime/disconnect.js";
import { browserOpener, deletedRules, pasteDeps, removedRules, TOOL_SET_HINT, UNKNOWN, type Command } from "./shared.js";
import { paths } from "../setup/paths.js";

export const granola: Command = async (sub, rest, { io, openManaged }) => {
  if (!["check", "connect", "disconnect"].includes(sub ?? "")) return UNKNOWN;
  if (sub === "connect") {
    if (rest.some((a) => a !== "--paste")) return UNKNOWN;
    const config = loadConfig();
    const vault = new GranolaVault(paths.upstreamDir("granola"), Date.now, io.fetch);
    const { app } = openManaged();
    // Files that Warden cannot access stop the command here, before the owner signs in.
    endedConnection(app, { provider: "granola" });
    await connectGranola({ mcpUrl: config.granola.mcp_url, vault, fetchImpl: io.fetch, openUrl: browserOpener(io), out: io.out,
      store: (credentials, save) => {
        const deleted = replaceCredentials(app, { provider: "granola" }, credentials, save);
        if (deleted) io.out(`${deletedRules(deleted, "Granola")} from an earlier connection.`);
      },
      ...pasteDeps(config, rest.includes("--paste"), io) });
    io.out("Connected Granola (read-only). The granola_* tools are on. Granola's ask tool stays off until you add a rule.");
    io.out(TOOL_SET_HINT);
    return 0;
  }
  const config = loadConfig();
  const vault = new GranolaVault(paths.upstreamDir("granola"), Date.now, io.fetch);
  if (sub === "disconnect" && !rest.length) {
    const deleted = disconnectIntegration(openManaged().app, { provider: "granola" });
    io.out("Granola credentials deleted. Granola access tokens expire on their own. Remove Warden in your Granola settings to end access now.");
    io.out(removedRules(deleted, "Granola"));
    io.out(TOOL_SET_HINT);
    return 0;
  }
  if (sub === "check") {
    const { values } = parseArgs({ args: rest, options: { accept: { type: "boolean" } } });
    const credentials = vault.load();
    if (!credentials) throw new Error("Granola is not connected. Run warden granola connect.");
    const upstream = new UpstreamMcp({ url: config.granola.mcp_url, allowlist: GRANOLA_ALLOWLIST, textResult: true, fetchImpl: io.fetch,
      bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
    const tools = await upstream.listTools();
    const current = fingerprintTools(tools);
    const { blocked } = compareFingerprint(credentials.fingerprint, current, GRANOLA_ALLOWLIST);
    const hidden = tools.map((t) => t.name).filter((name) => !GRANOLA_ALLOWLIST.includes(name));
    const missing = GRANOLA_ALLOWLIST.filter((name) => !(name in current.tools));
    if (hidden.length) io.out(`Hidden until reviewed (Warden does not offer them): ${hidden.join(", ")}`);
    if (missing.length) io.err(`Granola no longer offers: ${missing.join(", ")}`);
    if (!blocked.length && credentials.fingerprint) { io.out("Granola tools match the pinned list."); return 0; }
    if (blocked.length) io.err(`Changed since the pin: ${blocked.join(", ")}`);
    if (!values.accept) { io.err("Run warden granola check --accept to pin the current tools."); return 1; }
    // audit the manual accept first. If the entry cannot be written, the old pin stays.
    openManaged().app.audit.append(toolChangeEntry(manualChange("granola", credentials.fingerprint, current, GRANOLA_ALLOWLIST, upstream.url), new Date().toISOString()));
    vault.pin(current);
    io.out("Pinned the current Granola tools.");
    io.out(TOOL_SET_HINT);
    return 0;
  }
  return UNKNOWN;
};
