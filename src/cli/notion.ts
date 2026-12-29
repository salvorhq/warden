/** warden notion connect, check and disconnect. */
import { parseArgs } from "node:util";
import { loadConfig } from "../config.js";
import { connectNotion, review } from "../notion/connect.js";
import { NotionVault } from "../notion/credentials.js";
import { NOTION_ALLOWLIST, NOTION_TOOLS, upstreamFor } from "../notion/mapping.js";
import type { NotionTool } from "../notion/types.js";
import { compareFingerprint, fingerprintTools, UpstreamMcp } from "../upstream/mcp.js";
import { manualChange, toolChangeEntry } from "../upstream/trust.js";
import { disconnectIntegration, endedConnection, replaceCredentials } from "../runtime/disconnect.js";
import { browserOpener, deletedRules, pasteDeps, removedRules, UNKNOWN, type Command } from "./shared.js";
import { paths } from "../setup/paths.js";

export const notion: Command = async (sub, rest, { io, openManaged }) => {
  if (!["check", "connect", "disconnect"].includes(sub ?? "")) return UNKNOWN;
  if (sub === "connect") {
    if (rest.some((a) => a !== "--paste")) return UNKNOWN;
    const config = loadConfig();
    const vault = new NotionVault(paths.upstreamDir("notion"), Date.now, io.fetch);
    const { app } = openManaged();
    // Files that Warden cannot access stop the command here, before the owner signs in.
    endedConnection(app, { provider: "notion" });
    await connectNotion({ mcpUrl: config.notion.mcp_url, vault, fetchImpl: io.fetch, openUrl: browserOpener(io), out: io.out,
      store: (credentials, save) => {
        const deleted = replaceCredentials(app, { provider: "notion" }, credentials, save);
        if (deleted) io.out(`${deletedRules(deleted, "Notion")} from an earlier connection.`);
      },
      ...pasteDeps(config, rest.includes("--paste"), io) });
    const saved = vault.load();
    io.out(`Connected Notion${saved?.workspace?.name ? ` (workspace ${saved.workspace.name})` : ""}. The notion_* tools are on. Every change asks you unless you add an exact rule.`);
    if (saved?.review?.hidden.length) io.out(`Hidden until reviewed (Warden does not offer them): ${saved.review.hidden.join(", ")}`);
    return 0;
  }
  const config = loadConfig();
  const vault = new NotionVault(paths.upstreamDir("notion"), Date.now, io.fetch);
  if (sub === "disconnect" && !rest.length) {
    const deleted = disconnectIntegration(openManaged().app, { provider: "notion" });
    io.out("Notion credentials deleted. Remove Warden under Settings > Connections in Notion to end access now.");
    io.out(removedRules(deleted, "Notion"));
    return 0;
  }
  if (sub === "check") {
    const { values } = parseArgs({ args: rest, options: { accept: { type: "boolean" } } });
    const credentials = vault.load();
    if (!credentials) throw new Error("Notion is not connected. Run warden notion connect.");
    const upstream = new UpstreamMcp({ url: config.notion.mcp_url, allowlist: NOTION_ALLOWLIST, textResult: true, fetchImpl: io.fetch,
      bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
    const current = fingerprintTools(await upstream.listTools());
    const found = review(credentials.fingerprint, current, Date.now());
    vault.update({ review: found });
    const { blocked } = compareFingerprint(credentials.fingerprint, current, NOTION_ALLOWLIST);
    if (found.hidden.length) io.out(`Hidden until reviewed (Warden does not offer them): ${found.hidden.join(", ")}`);
    const offered = new Set(Object.keys(current.tools));
    const off = (Object.keys(NOTION_TOOLS) as NotionTool[]).filter((tool) => !upstreamFor(tool, offered));
    if (off.length) io.out(`Notion does not offer these, so they stay off: ${off.join(", ")}`);
    if (found.missing.length) io.err(`Notion no longer offers: ${found.missing.join(", ")}`);
    if (!blocked.length && credentials.fingerprint && !found.missing.length) { io.out("Notion tools match the pinned list."); return 0; }
    if (blocked.length) io.err(`Changed since the pin: ${blocked.join(", ")}`);
    if (!values.accept) { io.err("Run warden notion check --accept to pin the current tools."); return 1; }
    // audit the manual accept first. If the entry cannot be written, the old pin stays.
    openManaged().app.audit.append(toolChangeEntry(manualChange("notion", credentials.fingerprint, current, NOTION_ALLOWLIST, upstream.url), new Date().toISOString()));
    vault.update({ fingerprint: current, review: review(current, current, Date.now()) });
    io.out("Pinned the current Notion tools.");
    return found.missing.length ? 1 : 0;
  }
  return UNKNOWN;
};
