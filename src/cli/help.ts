/** The usage text. One group per noun. */
import { platform } from "node:os";

const linux = platform() === "linux";

/** One usage entry: the syntax (extra strings continue it on more lines) and a short description. */
type HelpEntry = [syntax: string | string[], description: string];

/** Groups and the commands inside each group are in alphabetical order. A test checks the order and the width. */
export const HELP_GROUPS: [heading: string, entries: HelpEntry[]][] = [
  ["Agent", [
    [["agent add <id> [--owner-approval | --chat-approval]",
      "[--save-token] [--prompt-wait <seconds>]"], "Create an agent and show its token once"],
    ["agent approval <id> <owner|client>", "owner turns chat approval off"],
    ["agent list", "Show agents without tokens"],
    ["agent remove <id>", "Revoke the agent token"],
    ["agent rename <old-id> <new-id>", "Keep the token, rules, and pending requests"],
  ]],
  ["Approval", [
    ["approval <allow|deny> <request-id> [--resource <uri>]", "Record the owner's decision"],
    ["approval list", "Show requests that wait for the owner"],
    ["approval show <request-id>", "Show one request without private values"],
  ]],
  ["Audit", [
    ["audit tail [n]", "Show recent entries without values"],
    ["audit verify", "Check the hash chain"],
  ]],
  ["Bridge to Hosted Warden", [
    ["bridge beeper accounts [<id>... | --none]", "Show or choose the Beeper accounts that agents can read"],
    ["bridge beeper chats [<words>]", "Show the chat IDs for the local limits"],
    ["bridge beeper connect [--url <origin>]", "Connect the local Beeper API. It asks for the token"],
    ["bridge beeper disconnect", "Remove the Beeper token from this Mac"],
    ["bridge disconnect [--local-only]", "Revoke this Mac and remove its token"],
    ["bridge pair [--url <origin>] [--label <name>]", "Pair this Mac. It asks for the token"],
    ["bridge pause", "Stop all bridge access to this Mac"],
    ["bridge resume", "Let the bridge connect again"],
    ["bridge start", "Run the bridge in this terminal"],
    ["bridge status [--json]", "Show the pair, sources and connection"],
  ]],
  ["Chat and label", [
    ["chat label <chat> <label>", "Add a label to a chat"],
    ["chat list [--recent] [--label <name>] [--archived]", "Show chats without message text"],
    ["chat unlabel <chat> <label>", "Remove a label from a chat"],
    ["label list", "Show labels and their chat counts"],
  ]],
  ["Data", [
    ["data migrate --from <old WARDEN_HOME>", "Copy the data of an older install into this one"],
  ]],
  ["Email", [
    ["email label <address|@domain> <label>", "Add a label to a sender or a domain"],
    ["email recent [--account <id>] [--days <n>]", "Show recent correspondents without subjects or text"],
    ["email unlabel <address|@domain> <label>", "Remove a label from a sender or a domain"],
  ]],
  ["Feedback", [
    ["feedback export <attachment-id> <file>", "Export an attachment to a new private file"],
    ["feedback list [n]", "Show recent feedback IDs (default 20)"],
    ["feedback show <feedback-id>", "Show one message and its attachments"],
  ]],
  ["Funnel", [
    ["funnel check [--agent <id>]", "Test auth through the public Funnel route"],
  ]],
  ["Google (Gmail, Google Calendar, Google Drive)", [
    ["google check [<id>] [--accept]", "Compare Gmail's tools with the pinned list"],
    ["google connect <address> --id <id> [--path mcp|api] [--paste]", "Add a Google account"],
    ["google disconnect <id>", "Revoke and remove a Google account"],
    ["google list", "Show the Google accounts and their state"],
    ["google path <id> <mcp|api>", "Select the Gmail access path of an account"],
    ["google reconsent [<id>] [--paste]", "Sign in to Google again and add missing scopes"],
    ["google setup [--host <dns-name>] [--write-config]", "Check the Google sign-in setup"],
  ]],
  ["Granola", [
    ["granola check [--accept]", "Compare Granola's tools with the pinned list"],
    ["granola connect [--paste]", "Sign in to Granola in the browser (read-only meeting notes)"],
    ["granola disconnect", "Delete the stored Granola credentials"],
  ]],
  ["Notion", [
    ["notion check [--accept]", "Compare Notion's tools with the pinned list"],
    ["notion connect [--paste]", "Sign in to Notion in the browser (every change asks you)"],
    ["notion disconnect", "Delete the stored Notion credentials"],
  ]],
  ["Rule", [
    ["rule list", "Show rules. Change rules in the web app"],
  ]],
  ["Service", [
    ["service reboot <arm|verify|status>", "Verify recovery after a full reboot"],
    ["service restart [--no-reader]", linux ? "Restart the systemd user services" : "Restart the services and the WhatsApp reader"],
    ["service serve", "Run the MCP server in the foreground"],
    ["service start", linux ? "Start the systemd user services" : "Start the launchd services"],
    ["service status", linux ? "Show the status of the systemd user services" : "Show launchd and Funnel status"],
    ["service stop", linux ? "Stop the systemd user services" : "Stop the launchd services"],
  ]],
  ["Setup and help", [
    ["--version", "Show the Warden version"],
    ["doctor [service|google|granola|notion|whatsapp]", "Show each source's health and the command that fixes it"],
    ["help", "Show this text"],
    [["setup --name <name> [--alias <alias>]... [--no-tailscale] [--port 7410]",
      "[--home <dir>] [--agent <id>] [--funnel-port 10000] [--no-service]"],
    "Create the config, the database and the services"],
    ["setup [--interactive] [--defaults] [--home <dir>] [--skip <step>]...", "Set up Warden step by step. --help lists the flags"],
    ["uninstall [--dry-run] [--yes | -y] [--keep-data] [--disable-linger]", "Remove Warden and optionally keep its data"],
  ]],
  ["Token", [
    ["token rotate <agent-id|web|funnel>", "Replace a token. The old one stops working"],
    ["token show <agent-id> [--print]", "Copy the saved agent token. --print prints it"],
    ["token show web", "Show the web access token"],
  ]],
  ["Trust", [
    ["trust log [n]", "Show the tool changes accepted automatically"],
    ["trust revoke <granola|notion|google>", "Stop the automatic accepts for an upstream"],
    ["trust set <granola|notion|google|all> <auto|strict|default>", "Choose how tool changes are handled"],
    ["trust show", "Show which upstreams accept tool changes automatically"],
  ]],
  ["Vault", [
    ["vault clear <key>", "Remove a value"],
    ["vault import <file.yaml>", "Import values by key"],
    ["vault list", "Show keys and value presence"],
    ["vault set <key> <value>", "Set a string or JSON value"],
  ]],
  ["Web", [
    [["web serve [--host <ip>]... [--name <dns-name>]...", "[--public-origin https://<name>:<port>]... [--port 7420]"],
      "Serve the owner web app"],
  ]],
  ["WhatsApp", [
    ["whatsapp check", "Check the WhatsApp reader and its macOS access"],
  ]],
];

/** The descriptions start in this column. A longer syntax gets its description on the next line. */
const DESCRIPTION_COLUMN = 36;

function usageText(): string {
  const lines = ["Usage: warden <command>"];
  for (const [heading, entries] of HELP_GROUPS) {
    lines.push("", heading);
    for (const [syntax, description] of entries) {
      const [first, ...more] = typeof syntax === "string" ? [syntax] : syntax;
      const head = `  ${first}`;
      if (!more.length && head.length < DESCRIPTION_COLUMN - 1) { lines.push(head.padEnd(DESCRIPTION_COLUMN) + description); continue; }
      lines.push(head, ...more.map((line) => `      ${line}`), " ".repeat(DESCRIPTION_COLUMN) + description);
    }
  }
  return lines.join("\n");
}

export const USAGE = usageText();
