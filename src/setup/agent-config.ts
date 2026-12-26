/**
 * The agents that setup offers, and the MCP config of each one. The text matches the Agents page of the dashboard.
 * A text never holds the token, and no command puts the token in its arguments: shell history, shared files and process lists
 * would show it. Codex reads the token from its own file, because Codex Desktop does not get the variables of a shell; its command
 * gets the token through a pipe. A client that reads the environment gets the token from "warden token show", inside $( ), so the terminal
 * does not show it. For the others, the owner copies it with one command.
 */
import { clientOf, type AgentClient } from "../agent-clients.js";
import { CODEX_STEPS, codexCommand, codexToml } from "../codex-setup.js";
import { RESERVED_TOKEN_NAMES } from "../token-files.js";
import { shellQuote, wardenCommand } from "./plan.js";

export interface AgentPick { id: string; label: string; client: AgentClient; hint: string }

export const AGENT_PICKS: readonly AgentPick[] = Object.freeze([
  { id: "claude-code", label: "Claude Code", client: "claude", hint: ".mcp.json in your project" },
  { id: "codex", label: "Codex", client: "codex", hint: "~/.codex/config.toml" },
  { id: "cursor", label: "Cursor", client: "cursor", hint: "~/.cursor/mcp.json" },
  { id: "grok-bot", label: "Grok Bot", client: "grok", hint: "its MCP settings" },
  { id: "custom-mcp", label: "Other MCP client", client: "custom", hint: "any client with HTTP MCP" },
]);

/** The pick for an agent ID. An ID that is not in the list keeps its own name. */
export function agentPick(id: string): AgentPick {
  return AGENT_PICKS.find((p) => p.id === id) ?? { id, label: `agent "${id}"`, client: clientOf({ id }) ?? "custom", hint: "its MCP settings" };
}

/** Why this ID cannot name an agent, or undefined. "warden token show web" shows the dashboard token, not the token of an agent "web". */
export function agentIdProblem(id: string): string | undefined {
  return RESERVED_TOKEN_NAMES.includes(id) ? `The agent ID "${id}" is reserved: Warden uses it for its own token. Give another ID, such as ${id}-agent.` : undefined;
}

/** Stands for the MCP address when Warden listens only on a Unix socket. */
export const NO_MCP_URL = "<warden-mcp-url>";

/** One part of the instructions. "copy" lines print without a frame, so a selection holds only the text. */
export type ConfigPart = { say: string } | { copy: string[] };

/** home: the data folder when it is not the default. The commands then select it. */
export function agentConfig(pick: AgentPick, o: { url: string; macos: boolean; home?: string; saved?: boolean }): ConfigPart[] {
  const json = (bearer: string) => JSON.stringify({ mcpServers: { warden: { type: "http", url: o.url, headers: { Authorization: bearer } } } }, null, 2).split("\n");
  // Split long commands only at shell word boundaries or between adjacent quoted path segments.
  // The last line leaves room for "end", which the caller adds to it.
  const shell = (prefix: string, suffix: string, end = ""): string[] => {
    const line = prefix + wardenCommand("token show " + pick.id + suffix, o.home);
    // Without "saved", as in "warden setup", only the Codex commands split.
    if ((!o.saved && pick.client !== "codex") || line.length + end.length <= 80) return [line];
    const command = "warden token show " + pick.id + suffix;
    const lines: string[] = [];
    if (o.home) {
      let segment = "";
      let head = prefix + "WARDEN_HOME=";
      for (const char of o.home) {
        if (head.length + shellQuote(segment + char).length > 78) {
          lines.push(head + shellQuote(segment) + "\\");
          head = "";
          segment = "";
        }
        segment += char;
      }
      lines.push(head + shellQuote(segment) + " \\");
      prefix = "  ";
    }
    return [...lines, ...(prefix.length + command.length + end.length <= 80 ? [prefix + command]
      : [prefix + "warden token show \\", "  " + pick.id + suffix])];
  };
  const start = (command: string): ConfigPart[] => o.saved === false
    ? [{ say: "Set WARDEN_TOKEN to the token above in your environment. Then start the client." }, { copy: [command] }]
    : [{ say: "Start it with its token:" }, { copy: [...shell('export WARDEN_TOKEN="$(', ' --print)"'), command] }];
  if (pick.client === "claude") return [{ say: "Add this to .mcp.json in your project:" }, { copy: json("Bearer ${WARDEN_TOKEN}") }, ...start("claude")];
  const placeToken: ConfigPart[] = o.saved === false ? [{ say: "Replace <token> with the token above." }] : [
    { say: o.macos ? "Copy the token, then put it in place of <token>:" : "Show the token, then put it in place of <token>:" },
    { copy: shell("", o.macos ? "" : " --print") }];
  if (pick.client === "codex") {
    return [{ say: "This one setup works for Codex CLI and Codex Desktop. Both read ~/.codex/config.toml. If that file already has settings, the setup command below is the easy way. This is the text to add by hand:" },
      { copy: codexToml(o.url, true).split("\n") },
      { say: "To edit the file by hand, follow these steps:" },
      // The terminal view wraps a "say" text, and a wrapped command cannot be pasted. So the check gets its own lines, of at most 80 characters.
      ...CODEX_STEPS.flatMap((step, i): ConfigPart[] => {
        const check = /`(if [^`]+)`/.exec(step);
        const say = `${i + 1}. ${(check ? step.replace(check[0], "the command below") : step).replaceAll("`", "")}`;
        return check ? [{ say }, { copy: check[1]!.replace(/(\|\||&&(?= \[ -z)|;(?= then)) /g, "$1\n  ").split("\n") }] : [{ say }];
      }),
      ...placeToken,
      { say: `Or run the setup command. It ${o.saved === false ? "asks for the token" : "uses the saved token"}, updates that file and keeps your other settings:` },
      { copy: codexCommand(o.url, o.saved === false ? undefined : shell("", " --print", " |")).split("\n") },
      { say: "Then quit Codex and open it again. The file holds the token, so do not share it." }];
  }
  return [{ say: pick.client === "cursor" ? "Add this to ~/.cursor/mcp.json:" : `Add this to the MCP settings of ${pick.client === "custom" ? "your client" : pick.label}:` }, { copy: json("Bearer <token>") }, ...placeToken];
}
