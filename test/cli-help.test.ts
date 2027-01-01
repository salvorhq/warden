import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { runCli } from "../src/cli.js";
import { DESCRIPTION_COLUMN, HELP_GROUPS, HELP_TAGLINE, usageText } from "../src/cli/help.js";
import { createUi } from "../src/cli/ui.js";
import { WARDEN_VERSION } from "../src/version.js";

// Every command of the new grammar: warden <noun> <action>. Each command, flag and argument must be in the usage text,
// and the usage text must name no other command.
const NEW_SYNTAX = `
  agent add
  agent add <id> [--owner-approval | --chat-approval] [--save-token] [--prompt-wait <seconds>]
  agent approval <id> <owner|client>
  agent list | remove <id> | rename <old-id> <new-id>
  agent settings <id> [--approval-hold <0-55|default>] [--webhook-url <url>] [--webhook-secret-stdin | --new-webhook-secret] [--webhook-allow-private <yes|no>] [--remove-webhook]
  approve
  approval
  connect [google|granola|notion|superlist|beeper|whatsapp] [args...]
  approval <allow|deny> <request-id> [--resource <uri>]
  approval list | show <request-id>
  audit tail [n] [--utc] [-f | --follow] [--json] | verify
  beeper accounts [<id>...] [--none]
  beeper connect [--url <address>]
  beeper disconnect
  beeper resolve <command-id> <--sent | --not-sent>
  beeper status [--json]
  bridge beeper accounts [<id>... | --none]
  bridge beeper chats [<words>]
  bridge beeper connect [--url <origin>]
  bridge beeper disconnect
  bridge beeper writes <on | off | status>
  bridge disconnect [--local-only] | pause | resume | start | status [--json]
  bridge pair [--url <origin>] [--label <name>]
  mcp stdio --url <address>
  chat label <chat> <label> | unlabel <chat> <label>
  chat list [--recent] [--label <name>] [--archived]
  label list
  data migrate --from <old WARDEN_HOME>
  email label <address|@domain> <label> | unlabel <address|@domain> <label>
  email recent [--account <id>] [--days <n>]
  feedback export <attachment-id> <file>
  feedback list [n] | show <feedback-id>
  funnel check [--agent <id>]
  google check [<id>] [--accept]
  google connect <address> --id <id> [--path api|mcp] [--paste]
  google disconnect <id> | list | path <id> <mcp|api>
  google reconsent [<id>] [--paste]
  google setup [--host <dns-name>] [--write-config]
  granola check [--accept] | connect [--paste] | disconnect
  notion check [--accept] | connect [--paste] | disconnect
  superlist check [--accept] | connect [--paste] | disconnect
  rule list
  service reboot <arm|verify|status>
  service restart [--no-reader]
  service serve | start | status | stop
  --version
  doctor [service|google|granola|notion|superlist|beeper|whatsapp] [--fix] [--json]
  help
  setup --name <name> [--alias <alias>]... [--no-tailscale] [--port 7410] [--home <dir>] [--agent <id>] [--funnel-port 10000] [--no-service]
  setup [--interactive] [--defaults] [--home <dir>] [--skip <step>]...
  uninstall [--dry-run] [--yes | -y] [--keep-data] [--disable-linger]
  update [--check | --dry-run] [--no-restart] [--dir <folder>]
  token rotate <agent-id|web|funnel>
  token show <agent-id> [--print]
  token show web
  trust log [n] | revoke <granola|notion|google|superlist> | show
  trust set <granola|notion|google|superlist|all> <auto|strict|default>
  vault clear <key> | import <file.yaml> | list | set <key> <value>
  web serve [--host <ip>]... [--name <dns-name>]... [--public-origin https://<name>:<port>]... [--port 7420]
  whatsapp check | enable`;

/** Split on " | " outside brackets and parentheses: "[--a | --b]" is one option, not two commands. */
function splitTop(line: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if ("[(<".includes(line[i]!)) depth++;
    else if ("])>".includes(line[i]!)) depth--;
    else if (depth === 0 && line.startsWith(" | ", i)) { parts.push(line.slice(start, i)); start = i + 3; }
  }
  return [...parts, line.slice(start)];
}

/** "agent list | remove <id>" means "agent list" and "agent remove <id>". Each result is the command words without arguments. */
function commandsOf(syntax: string): string[] {
  const out: string[] = [];
  for (const line of syntax.trim().split("\n")) {
    const [first, ...more] = splitTop(line.trim()).map((part) => part.match(/^(?:-?-?[a-z][\w-]* ?)+/)?.[0].trim());
    const prefix = first?.includes(" ") ? `${first.split(" ")[0]} ` : "";
    for (const command of [first, ...more.map((c) => c && prefix + c)]) if (command) out.push(command);
  }
  return out;
}

async function run(...argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out, err };
}

async function usage(...argv: string[]): Promise<string> {
  const r = await run(...argv);
  return [...r.out, ...r.err].join("\n");
}

/** Groups of command lines. A command line starts with two spaces and the description starts in one column. */
function groups(text: string): { heading: string; commands: string[] }[] {
  const result: { heading: string; commands: string[] }[] = [];
  // The header and the short start come before the first group.
  const lines = text.split("\n");
  for (const line of lines.slice(lines.indexOf("Setup and help"))) {
    if (!line) continue;
    if (!line.startsWith(" ")) result.push({ heading: line, commands: [] });
    else if (/^  \S/.test(line)) result.at(-1)!.commands.push(line.slice(2));
  }
  return result;
}

describe("usage text", () => {
  it("is the same for a bare warden, help, --help and -h", async () => {
    const bare = await usage();
    expect(bare.startsWith(`warden v${WARDEN_VERSION}\n${HELP_TAGLINE}\n\nUsage: warden <command> [options]\n\nStart here\n`)).toBe(true);
    for (const command of ["setup", "doctor", "web serve"]) expect(bare).toMatch(new RegExp(`^  warden ${command} {2,}\\S`, "m"));
    for (const flag of ["help", "--help", "-h"]) expect(await usage(flag)).toBe(bare);
  });

  it.each([80, 100])("fits in %i columns and breaks no word", (columns) => {
    const words = (text: string) => text.split(/\s+/).filter(Boolean);
    const text = usageText(createUi({ stream: { write: () => {} }, env: {}, columns }));
    for (const line of text.split("\n")) expect(line.length, line).toBeLessThanOrEqual(columns);
    // Every description fits beside its command, so none continues on a second line.
    expect(text).not.toMatch(/^ {20}/m);
    expect(words(text)).toEqual(words(usageText(createUi({ stream: { write: () => {} }, env: {}, columns: 400 }))));
  });

  it.each([40, 50, 59, 60, 70])("puts each description below its command at %i columns", (columns) => {
    const text = usageText(createUi({ stream: { write: () => {} }, env: {}, columns }));
    for (const line of text.split("\n")) expect(line.length, line).toBeLessThanOrEqual(columns);
    if (columns < 60) expect(text).toContain("\n  warden setup\n    Set up Warden, sources and agents\n");
    // A long choice can break after a "|", so compare the text without its spaces.
    const words = (s: string) => s.replace(/\s+/g, "");
    expect(words(text)).toEqual(words(usageText(createUi({ stream: { write: () => {} }, env: {}, columns: 400 }))));
  });

  it("has no line over the width from 20 to 39 columns, and loses no text", () => {
    const at = (columns: number) => usageText(createUi({ stream: { write: () => {} }, env: {}, columns }));
    const words = (s: string) => s.replace(/\s+/g, "");
    for (let columns = 20; columns < 40; columns++) {
      expect(at(columns).split("\n").filter((l) => l.length > columns), `${columns} columns`).toEqual([]);
      expect(words(at(columns))).toBe(words(at(400)));
    }
  });

  it("has the same text with colors, and no escape code without them", async () => {
    const colored = usageText(createUi({ stream: { write: () => {} }, env: { FORCE_COLOR: "3" } }));
    expect(colored).toContain("\x1b[38;2;212;162;89m");
    expect(stripVTControlCharacters(colored)).toBe(await usage());
    expect(await usage()).not.toContain("\x1b");
  });

  it("documents both terminal commands and direct source arguments", async () => {
    const help = await usage("--help");
    for (const command of ["approve", "approval", "agent add", "connect"]) {
      expect(help.split("\n").find(line => line.startsWith("  " + command + "  "))).toContain("terminal");
    }
    expect(help).toContain("[google|granola|notion|superlist|beeper|whatsapp] [args...]");
  });

  it("names every command, flag and argument of the new grammar", async () => {
    const text = await usage();
    const words = new Set(NEW_SYNTAX.match(/--?[a-z][\w-]*(?: -(?=$|\s))?|<[^>]+>|\[n\]|\b[a-z][a-z-]+\b/gm)!);
    expect(words.size).toBeGreaterThan(80);
    for (const word of words) expect(text, word).toContain(word);
    for (const command of commandsOf(NEW_SYNTAX)) expect(text, command).toMatch(new RegExp(`^  ${command.replace(/[-[\]]/g, "\\$&")}\\b`, "m"));
  });

  it("names no command outside the new grammar", async () => {
    const known = commandsOf(NEW_SYNTAX);
    for (const { commands } of groups(await usage())) {
      for (const line of commands) {
        const head = line.split(/ {2,}/)[0]!;
        expect(known.some((k) => head === k || head.startsWith(`${k} `)), head).toBe(true);
      }
    }
  });

  it("puts every command under a noun, except the top-level commands", async () => {
    const nouns = new Set(["agent", "approval", "audit", "beeper", "bridge", "chat", "label", "data", "email", "feedback", "funnel", "google", "granola",
      "mcp", "notion", "rule", "service", "superlist", "token", "trust", "vault", "web", "whatsapp"]);
    for (const line of NEW_SYNTAX.trim().split("\n")) {
      const [first, second] = line.trim().split(" ");
      if (line.trim() === "approval" || ["approve", "connect", "setup", "uninstall", "update", "doctor", "help", "--version"].includes(first!)) continue;
      expect(nouns.has(first!), line).toBe(true);
      // The second word is the action, or a choice of actions such as <allow|deny>.
      expect(second ?? "", line).toMatch(/^(?:[a-z][\w-]*|<[a-z|]+>)$/);
    }
  });

  it("groups the commands by task and sorts them inside each group", async () => {
    const list = groups(await usage());
    expect(list.map((g) => g.heading)).toEqual(HELP_GROUPS.map(([heading]) => heading));
    expect(list.length).toBeLessThan(10);
    for (const { heading, commands } of list) {
      const syntax = commands.map((c) => c.split(/ {2,}/)[0]!);
      expect(syntax, heading).toEqual([...syntax].sort());
    }
  });

  it("gives every command a description in one column", async () => {
    for (const line of (await usage()).split("\n")) {
      if (!/^  \S/.test(line)) continue;
      // The options of a command follow on lines indented by six spaces. The description is always beside the command.
      expect(line.slice(0, DESCRIPTION_COLUMN), line).toMatch(/ {2}$/);
      expect(line[DESCRIPTION_COLUMN], line).toMatch(/\S/);
    }
  });
});

describe("removed and unknown commands", () => {
  // An empty data folder: a removed command must fail before it reads a config or opens a database.
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "warden-help-"));
    process.env.WARDEN_HOME = home;
  });
  afterEach(() => {
    delete process.env.WARDEN_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  const REMOVED = [
    ["init", "--name", "Alex"], ["serve"], ["start"], ["stop"], ["status"], ["restart"], ["restart", "--reader"], ["service", "restart", "--reader"],
    ["check-reboot", "verify"], ["check-public"], ["migrate", "--from", "/tmp/old"],
    ["agents", "list"], ["agents", "rotate", "claude-code"], ["agents", "copy-token", "claude-code", "--show"],
    ["approvals", "list"], ["chats", "list"], ["labels", "list"], ["rules", "list"], ["rule", "set", "*"],
    ["gmail", "accounts"], ["gmail", "connect", "alex@example.com", "--id", "alex"], ["gmail", "check"], ["google", "accounts"],
    ["connect", "gmail"], ["approval"], ["approve", "list"], ["granola"], ["notion"], ["funnel", "rotate-token"],
    ["web"], ["web", "token"], ["web", "token", "--rotate"], ["trust"], ["token"], ["token", "show"], ["token", "show", "funnel"],
    ["agent"], ["service"], ["service", "reboot", "now"], ["data"], ["whatsapp"], ["doctor", "gmail"], ["bogus"],
  ];

  it.each(REMOVED.map((argv) => [argv.join(" "), argv]))("warden %s prints one Unknown command line and the usage, exit 1", async (_name, argv) => {
    const r = await run(...(argv as string[]));
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err[0]).toBe(`Unknown command: warden ${(argv as string[]).join(" ")}`);
    expect(r.err.slice(1)).toEqual([await usage()]);
  });

  it("never echoes a vault value", async () => {
    const r = await run("vault", "sett", "person_dob", "1980-02-29");
    expect(r.err[0]).toBe(["Unknown command:", "warden", "vault", "sett"].join(" "));
    expect(r.err.join("\n")).not.toContain("1980");
  });

  it("never echoes an argument of a bridge command", async () => {
    const token = `wdb_t_${"a".repeat(26)}.${"0".repeat(32)}.${"S".repeat(43)}`;
    for (const argv of [["pair", token], ["pair", "--token", token], ["pair", `--token=${token}`], [token], ["start", token], ["status", `--${token}`]]) {
      const r = await run("bridge", ...argv);
      expect(r.code).toBe(1);
      expect(r.err[0]).toBe(argv[0] === token ? "Unknown command: warden bridge" : `Unknown command: warden bridge ${argv[0]}`);
      expect([...r.out, ...r.err].join("\n")).not.toContain("SSS");
    }
  });

  it("shows no control character from the words given", async () => {
    const r = await run("bogus\u001b]0;x\u0007");
    expect(r.err[0]).toBe("Unknown command: warden bogus?]0;x?");
  });
});
