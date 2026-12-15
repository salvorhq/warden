import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";

// The command part of every line of the usage text before the regroup. Each command and flag must stay.
const OLD_SYNTAX = `
  setup [--name <name>] [--funnel-port 10000] [--help]
  init --name <name> [--alias <alias>]... [--no-tailscale]
  serve
  start | stop | restart [--reader]
  status
  check-reboot <arm|verify|status>
  check-public [--agent <id>]
  agents add <id> [--owner-approval | --native-approval | --chat-approval] [--save-token] [--prompt-wait <seconds>]
  agents list | remove <id> | rotate <id> | copy-token <id> [--show]
  agents approval <id> <owner|client|native>
  approvals list | show <request-id>
  approvals <allow|deny> <request-id> [--resource <uri>]
  feedback list [n] | show <feedback-id>
  feedback export <attachment-id> <file>
  funnel rotate-token
  agents rename <old-id> <new-id>
  vault set <key> <value> | import <file.yaml> | list | clear <key>
  rules list
  web [--host <ip>]... [--name <dns-name>]... [--public-origin https://<name>:<port>]... [--port 7420]
  web token [--rotate]
  chats list [--recent] [--label <name>] [--archived]
  chats label <chat> <label> | unlabel <chat> <label>
  labels list
  whatsapp check
  connect granola [--paste]
  granola check [--accept]
  granola disconnect
  connect notion [--paste]
  notion check [--accept]
  notion disconnect
  gmail setup [--host <dns-name>] [--write-config]
  gmail connect <address> --id <id> [--path mcp|api] [--paste]
  gmail accounts | path <id> mcp|api | disconnect <id>
  gmail check [<id>] [--accept]
  google reconsent <id> [--paste]
  email recent [--account <id>] [--days <n>]
  email label <address|@domain> <label> | unlabel <address|@domain> <label>
  audit verify | tail [n]
  memory watch [--debounce-ms 1000] [--rescan-minutes 10]
  memory scan
  memory status [--recent <n>]
  memory install [--print] | uninstall
  memory forget (--id <n>... | --path <p> | --match <text> | --regex <re>) [--ignore-case] [--delete] [--dry-run] --reason <text>
  --match -`;

async function usage(...argv: string[]): Promise<string> {
  const out: string[] = [];
  const err: string[] = [];
  await runCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return [...out, ...err].join("\n");
}

/** Groups of command lines. A command line starts with two spaces and the description starts in one column. */
function groups(text: string): { heading: string; commands: string[] }[] {
  const result: { heading: string; commands: string[] }[] = [];
  for (const line of text.split("\n").slice(1)) {
    if (!line) continue;
    if (!line.startsWith(" ")) result.push({ heading: line, commands: [] });
    else if (/^  \S/.test(line)) result.at(-1)!.commands.push(line.slice(2));
  }
  return result;
}

describe("usage text", () => {
  it("is the same for a bare warden, help, --help and -h", async () => {
    const bare = await usage();
    expect(bare.startsWith("Usage: warden <command>")).toBe(true);
    for (const flag of ["help", "--help", "-h"]) expect(await usage(flag)).toBe(bare);
  });

  it("fits in 100 columns", async () => {
    for (const line of (await usage()).split("\n")) expect(line.length, line).toBeLessThanOrEqual(100);
  });

  it("keeps every command, flag and argument of the old text", async () => {
    const text = await usage();
    const words = new Set(OLD_SYNTAX.match(/--?[a-z][\w-]*(?: -(?=$|\s))?|<[^>]+>|\[n\]|\b[a-z][a-z-]+\b/gm)!);
    expect(words.size).toBeGreaterThan(80);
    for (const word of words) expect(text, word).toContain(word);
    for (const line of OLD_SYNTAX.trim().split("\n")) {
      // "agents list | remove <id>" means "agents list" and "agents remove <id>".
      const [first, ...more] = line.trim().split(" | ").map((part) => part.match(/^(?:[a-z][\w-]* ?)+/)?.[0].trim());
      const prefix = first?.includes(" ") ? `${first.split(" ")[0]} ` : "";
      for (const command of [first, ...more.map((c) => c && prefix + c)]) {
        if (command) expect(text, command).toMatch(new RegExp(`^  ${command}\\b`, "m"));
      }
    }
  });

  it("sorts the groups and the commands in each group", async () => {
    const list = groups(await usage());
    expect(list.length).toBeGreaterThan(10);
    const headings = list.map((g) => g.heading);
    expect(headings).toEqual([...headings].sort());
    for (const { heading, commands } of list) {
      const syntax = commands.map((c) => c.split(/ {2,}/)[0]!);
      expect(syntax, heading).toEqual([...syntax].sort());
    }
  });

  it("gives every command a description in one column", async () => {
    const column = 36;
    const lines = (await usage()).split("\n");
    for (const [i, line] of lines.entries()) {
      if (!/^  \S/.test(line)) continue;
      // A long syntax continues on lines indented by six spaces. The description follows on its own line.
      let next = i + 1;
      while (/^ {6}\S/.test(lines[next] ?? "")) next++;
      const inline = line.length > column && line[column - 1] === " " && line[column] !== " " && next === i + 1;
      const own = new RegExp(`^ {${column}}\\S`).test(lines[next] ?? "") && !/ {2}\S/.test(line.slice(2));
      expect(inline || own, line).toBe(true);
    }
  });
});
