/**
 * The agents that setup offers, and the MCP config of each one. The text matches the Agents page of the dashboard.
 * A text never holds the token, and no command puts the token in its arguments: shell history, shared files and process lists
 * would show it. A client that reads the environment gets the token from its file when it starts. For the others, the
 * owner copies it with one command.
 */
import { clientOf, type AgentClient } from "../agent-clients.js";

export interface AgentPick { id: string; label: string; client: AgentClient; hint: string }

export const AGENT_PICKS: readonly AgentPick[] = Object.freeze([
  { id: "claude-code", label: "Claude Code", client: "claude", hint: ".mcp.json in your project" },
  { id: "codex", label: "Codex CLI", client: "codex", hint: "~/.codex/config.toml" },
  { id: "cursor", label: "Cursor", client: "cursor", hint: "~/.cursor/mcp.json" },
  { id: "grok-bot", label: "Grok Bot", client: "grok", hint: "its MCP settings" },
  { id: "custom-mcp", label: "Other MCP client", client: "custom", hint: "any client with HTTP MCP" },
]);

/** The pick for an agent ID. An ID that is not in the list keeps its own name. */
export function agentPick(id: string): AgentPick {
  return AGENT_PICKS.find((p) => p.id === id) ?? { id, label: `agent "${id}"`, client: clientOf({ id }) ?? "custom", hint: "its MCP settings" };
}

/** Stands for the MCP address when Warden listens only on a Unix socket. */
export const NO_MCP_URL = "<warden-mcp-url>";

/** One part of the instructions. "copy" lines print without a frame, so a selection holds only the text. */
export type ConfigPart = { say: string } | { copy: string[] };

/** A path as one shell word. "~/" stays outside the quotes, so the shell expands it. */
export function shellPath(path: string): string {
  return /^[\w@%+=:,./~-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

export function agentConfig(pick: AgentPick, o: { url: string; tokenPath: string; macos: boolean }): ConfigPart[] {
  const json = (bearer: string) => JSON.stringify({ mcpServers: { warden: { type: "http", url: o.url, headers: { Authorization: bearer } } } }, null, 2).split("\n");
  const start = (command: string): ConfigPart[] => [{ say: "Start it with its token:" }, { copy: [`WARDEN_TOKEN="$(cat ${shellPath(o.tokenPath)})" ${command}`] }];
  if (pick.client === "claude") return [{ say: "Add this to .mcp.json in your project:" }, { copy: json("Bearer ${WARDEN_TOKEN}") }, ...start("claude")];
  if (pick.client === "codex") {
    return [{ say: "Add this to ~/.codex/config.toml:" },
      { copy: ["[mcp_servers.warden]", `url = "${o.url}"`, 'bearer_token_env_var = "WARDEN_TOKEN"', "tool_timeout_sec = 90"] }, ...start("codex")];
  }
  return [{ say: pick.client === "cursor" ? "Add this to ~/.cursor/mcp.json:" : `Add this to the MCP settings of ${pick.client === "custom" ? "your client" : pick.label}:` }, { copy: json("Bearer <token>") },
    { say: o.macos ? "Copy the token, then put it in place of <token>:" : "Show the token, then put it in place of <token>:" },
    { copy: [`warden token show ${pick.id}${o.macos ? "" : " --print"}`] }];
}
