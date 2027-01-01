/** The usage text: a short start, then one group of commands per task. */
import { platform } from "node:os";
import { WARDEN_VERSION } from "../version.js";
import { cells, plainUi, wrap, type Ui } from "./ui.js";

const linux = platform() === "linux";

/**
 * One usage entry: the command with its required words, a short description, and the options.
 * The options go below the command in a quiet tone, so the command column stays narrow and every description starts in one column.
 */
type HelpEntry = [command: string, description: string, ...options: string[]];

export const HELP_TAGLINE = "Asks you before an AI agent reads your private data.";

/** The three commands of a new install. The groups below list them again with their options. */
export const QUICKSTART: readonly (readonly [string, string])[] = [
  ["warden setup", "Set up Warden, sources and agents"],
  ["warden doctor", "Check every part and show each fix"],
  ["warden web serve", "Run the dashboard in this terminal"],
];

/** The groups follow the work of an owner: set up, connect, decide, look, run. Commands inside a group are in alphabetical order. */
export const HELP_GROUPS: [heading: string, entries: HelpEntry[]][] = [
  ["Setup and help", [
    ["--version", "Show the Warden version"],
    ["connect", "Choose an integration in a terminal", "[google|granola|notion|superlist|beeper|whatsapp] [args...]"],
    ["doctor", "Check sources. --fix shows steps only", "[service|google|granola|notion|superlist|beeper|whatsapp]", "[--fix]", "[--json]"],
    ["help", "Show this text"],
    ["setup", "Step by step. --help lists every flag", "[--interactive]", "[--defaults]", "[--home <dir>]", "[--skip <step>]..."],
    ["setup --name <name>", "From flags. Asks only for a missing key", "[--alias <alias>]...", "[--no-tailscale]", "[--port 7410]",
      "[--home <dir>]", "[--agent <id>]", "[--funnel-port 10000]", "[--no-service]"],
    ["uninstall", "Remove Warden. It can keep your data", "[--dry-run]", "[--yes | -y]", "[--keep-data]", "[--disable-linger]"],
    ["update", "Pull, build, install and restart Warden", "[--check | --dry-run]", "[--no-restart]", "[--dir <folder>]"],
  ]],
  ["Google (Gmail, Calendar, Drive)", [
    ["google check", "Compare Gmail tools with the pinned list", "[<id>]", "[--accept]"],
    ["google connect <address> --id <id>", "Add a Google account", "[--path api|mcp]", "[--paste]"],
    ["google disconnect <id>", "Remove an account and its allow rules"],
    ["google list", "Show the Google accounts and their state", "[--extended]"],
    ["google path <id> <mcp|api>", "Select the Gmail access path"],
    ["google reconsent", "Sign in again and add missing scopes", "[<id>]", "[--paste]"],
    ["google setup", "Check the Google sign-in setup", "[--host <dns-name>]", "[--write-config]"],
  ]],
  ["Beeper, Granola, Notion, Superlist and WhatsApp", [
    ["beeper accounts", "Choose the accounts that agents can use", "[<id>...]", "[--none]"],
    ["beeper connect", "Connect to Beeper. It asks for the token", "[--url <address>]"],
    ["beeper disconnect", "Delete the token and the Allow rules"],
    ["beeper resolve <command-id>", "Close a send with no known result", "<--sent | --not-sent>"],
    ["beeper status", "Show the connection and open sends", "[--json]"],
    ["granola check", "Compare tools with the pinned list", "[--accept]"],
    ["granola connect", "Sign in to Granola (read-only notes)", "[--paste]"],
    ["granola disconnect", "Delete the sign-in and its allow rules"],
    ["notion check", "Compare tools with the pinned list", "[--accept]"],
    ["notion connect", "Sign in to Notion (every change asks you)", "[--paste]"],
    ["notion disconnect", "Delete the sign-in and its allow rules"],
    ["superlist check", "Compare tools with the pinned list", "[--accept]"],
    ["superlist connect", "Sign in to Superlist (new tasks ask you)", "[--paste]"],
    ["superlist disconnect", "Delete its credentials and its allow rules"],
    ["whatsapp check", "Check the reader and its macOS access"],
    ["whatsapp enable", "Set up the reader on macOS"],
  ]],
  ["Hosted Warden bridge", [
    ["bridge beeper accounts", "Choose the accounts that agents can read", "[<id>... | --none]"],
    ["bridge beeper chats", "Show the chat IDs for the local limits", "[<words>]"],
    ["bridge beeper connect", "Connect to Beeper. It asks for the token", "[--url <origin>]"],
    ["bridge beeper disconnect", "Remove the Beeper token from this Mac"],
    ["bridge beeper writes", "Permit drafts and sends. Default: off", "<on | off | status>"],
    ["bridge disconnect", "Revoke Mac, remove its token and service", "[--local-only (does not revoke)]"],
    ["bridge pair", "Pair this Mac and start its service", "[--url <origin>]", "[--label <name>]"],
    ["bridge pause", "Stop all bridge access to this Mac"],
    ["bridge resume", "Let the bridge connect again"],
    ["bridge start", "Run the bridge in this terminal"],
    ["bridge status", "Show the pair, sources and connection", "[--json]"],
  ]],
  ["Agents and tokens", [
    ["agent add", "Set up an agent in a terminal"],
    ["agent add <id>", "Create an agent and show its token once", "[--owner-approval | --chat-approval]", "[--save-token]", "[--prompt-wait <seconds>]"],
    ["agent approval <id>", "owner turns chat approval off, client on", "<owner|client>"],
    ["agent list", "Show agents without tokens"],
    ["agent remove <id>", "Revoke the agent token"],
    ["agent rename <old-id> <new-id>", "Keep the token, rules and requests"],
    ["agent settings <id>", "Show or change the wait and the webhook", "[--approval-hold <0-55|default>]", "[--webhook-url <url>]", "[--webhook-secret-stdin | --new-webhook-secret]", "[--webhook-allow-private <yes|no>]", "[--remove-webhook]"],
    ["mcp stdio --url <address>", "Relay a stdio client to Warden", "(token in WARDEN_MCP_TOKEN)"],
    ["token rotate <agent-id|web|funnel>", "Replace a token. The old one stops"],
    ["token show <agent-id>", "Copy the saved token. --print prints it", "[--print]"],
    ["token show web", "Show the web access token"],
  ]],
  ["Approvals, rules and trust", [
    ["approval", "Open the approval list in a terminal"],
    ["approval <allow|deny> <request-id>", "Record the owner's decision", "[--resource <uri>]"],
    ["approval list", "Show requests that wait for the owner"],
    ["approval show <request-id>", "Show one request without its values"],
    ["approve", "Inspect and decide requests in a terminal"],
    ["rule list", "Show rules. Change rules in the web app"],
    ["trust log [n]", "Show the tool changes accepted for you"],
    ["trust revoke", "Stop the automatic accepts of a source", "<granola|notion|google|superlist>"],
    ["trust set", "Choose how tool changes are handled", "<granola|notion|google|superlist|all>", "<auto|strict|default>"],
    ["trust show", "Show how each source handles changes"],
  ]],
  ["Your data and labels", [
    ["chat label <chat> <label>", "Add a label to a chat"],
    ["chat list", "Show chats without message text", "[--recent]", "[--label <name>]", "[--archived]"],
    ["chat unlabel <chat> <label>", "Remove a label from a chat"],
    ["data migrate --from", "Copy the data of an older install", "<old WARDEN_HOME>"],
    ["email label", "Add a label to a sender or a domain", "<address|@domain>", "<label>"],
    ["email recent", "Show recent senders, no subjects or text", "[--account <id>]", "[--days <n>]"],
    ["email unlabel", "Remove a label from a sender or a domain", "<address|@domain>", "<label>"],
    ["label list", "Show labels and their chat counts"],
    ["vault clear <key>", "Remove a value"],
    ["vault import <file.yaml>", "Import values by key"],
    ["vault list", "Show keys and value presence"],
    ["vault set <key> <value>", "Set a string or JSON value"],
  ]],
  ["Audit and feedback", [
    ["audit tail [n]", "Show recent entries. -f follows new ones", "[--utc]", "[-f | --follow]", "[--json]"],
    ["audit verify", "Check the hash chain"],
    ["feedback export", "Save an attachment to a private file", "<attachment-id>", "<file>"],
    ["feedback list [n]", "Show recent feedback IDs (default 20)"],
    ["feedback show <feedback-id>", "Show one message and its attachments"],
  ]],
  ["Services and web app", [
    ["funnel check", "Test sign-in through the public route", "[--agent <id>]"],
    ["service reboot", "Verify recovery after a full reboot", "<arm|verify|status>"],
    ["service restart", linux ? "Restart the background services" : "Restart the services and the reader", "[--no-reader]"],
    ["service serve", "Run the MCP server in the foreground"],
    ["service start", "Start the background services"],
    ["service status", linux ? "Show the background services" : "Show background services and Funnel"],
    ["service stop", "Stop the background services"],
    ["web serve", "Serve the owner web app", "[--host <ip>]...", "[--name <dns-name>]...", "[--public-origin https://<name>:<port>]...", "[--port 7420]"],
  ]],
];

/** On a wide enough terminal, every description starts in this column. The longest command with its required words fits before it. */
export const DESCRIPTION_COLUMN = Math.max(...HELP_GROUPS.flatMap(([, entries]) => entries.map(([command]) => cells(command)))) + 4;

/** Wrap a text so that no line is wider than the width: at its spaces, then after a "|", "/" or ":", then at any character. */
function fit(text: string, width: number): string[] {
  return wrap(text, width).flatMap((line) => {
    if (cells(line) <= width) return [line];
    const lines = [""];
    for (const part of line.split(/(?<=[|/:])/).flatMap((p) => cells(p) > width ? [...p] : [p])) {
      if (lines.at(-1) && cells(lines.at(-1)! + part) > width) lines.push(part);
      else lines[lines.length - 1] += part;
    }
    return lines;
  });
}

/** Join whole options into lines. An option breaks only when it is wider than the line. */
function optionLines(options: readonly string[], width: number): string[] {
  const lines: string[] = [];
  for (const option of options) {
    const last = lines.at(-1);
    if (last !== undefined && cells(last) + 1 + cells(option) <= width) lines[lines.length - 1] = `${last} ${option}`;
    else lines.push(...fit(option, width));
  }
  return lines;
}

/** The command words are bright, the placeholders and flags are gold. */
const styled = (ui: Ui, command: string): string =>
  command.split(" ").map((word) => /^[<[]|^--\w|[|>]$/.test(word) && word !== "--version" ? ui.tone("goldLight", word) : ui.bold(word)).join(" ");

export function usageText(ui: Ui = plainUi()): string {
  // A narrow terminal has no room for two columns, so the description goes below the command.
  const narrow = ui.width < DESCRIPTION_COLUMN + 24;
  const describe = (command: string, style: (s: string) => string, description: string) => {
    if (narrow) return [...fit(command, ui.width - 4).map((l, i) => (i ? "    " : "  ") + style(l)), ...fit(description, ui.width - 4).map((l) => `    ${l}`)];
    const [first = "", ...more] = wrap(description, ui.width - DESCRIPTION_COLUMN);
    return [`  ${style(command)}${" ".repeat(Math.max(2, DESCRIPTION_COLUMN - cells(command) - 2))}${first}`, ...more.map((l) => " ".repeat(DESCRIPTION_COLUMN) + l)];
  };
  const title = (heading: string) => fit(heading, ui.width).map((l) => ui.tone("gold", l));
  const usage = (word: string) => word === "<command>" ? ui.tone("goldLight", word) : word === "warden" ? word : ui.tone("dim", word);
  const lines = [`${ui.bold(ui.tone("gold", "warden"))} ${ui.tone("dim", `v${WARDEN_VERSION}`)}`, ...fit(HELP_TAGLINE, ui.width), "",
    ...fit("Usage: warden <command> [options]", ui.width).map((l) => l.split(" ").map(usage).join(" ")), "", ...title("Start here")];
  for (const [command, description] of QUICKSTART) lines.push(...describe(command, ui.bold, description));
  for (const [heading, entries] of HELP_GROUPS) {
    lines.push("", ...title(heading));
    for (const [command, description, ...options] of entries) {
      lines.push(...describe(command, (s) => styled(ui, s), description));
      lines.push(...optionLines(options, ui.width - 6).map((l) => `      ${ui.tone("dim", l)}`));
    }
  }
  return lines.join("\n");
}
