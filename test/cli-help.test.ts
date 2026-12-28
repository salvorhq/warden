import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";

// Every command of the new grammar: warden <noun> <action>. Each command, flag and argument must be in the usage text,
// and the usage text must name no other command.
const NEW_SYNTAX = `
  agent add <id> [--owner-approval | --chat-approval] [--save-token] [--prompt-wait <seconds>]
  agent approval <id> <owner|client>
  agent list | remove <id> | rename <old-id> <new-id>
  approval <allow|deny> <request-id> [--resource <uri>]
  approval list | show <request-id>
  audit tail [n] | verify
  bridge beeper accounts [<id>... | --none]
  bridge beeper chats [<words>]
  bridge beeper connect [--url <origin>]
  bridge beeper disconnect
  bridge disconnect [--local-only] | pause | resume | start | status [--json]
  bridge pair [--url <origin>] [--label <name>]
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
  google connect <address> --id <id> [--path mcp|api] [--paste]
  google disconnect <id> | list | path <id> <mcp|api>
  google reconsent [<id>] [--paste]
  google setup [--host <dns-name>] [--write-config]
  granola check [--accept] | connect [--paste] | disconnect
  notion check [--accept] | connect [--paste] | disconnect
  rule list
  service reboot <arm|verify|status>
  service restart [--no-reader]
  service serve | start | status | stop
  --version
  doctor [service|google|granola|notion|whatsapp]
  help
  setup --name <name> [--alias <alias>]... [--no-tailscale] [--port 7410] [--home <dir>] [--agent <id>] [--funnel-port 10000] [--no-service]
  setup [--interactive] [--defaults] [--home <dir>] [--skip <step>]...
  uninstall [--dry-run] [--yes | -y] [--keep-data] [--disable-linger]
  token rotate <agent-id|web|funnel>
  token show <agent-id> [--print]
  token show web
  trust log [n] | revoke <granola|notion|google> | show
  trust set <granola|notion|google|all> <auto|strict|default>
  vault clear <key> | import <file.yaml> | list | set <key> <value>
  web serve [--host <ip>]... [--name <dns-name>]... [--public-origin https://<name>:<port>]... [--port 7420]
  whatsapp check`;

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

  it("puts every command under a noun, except setup, uninstall, doctor, help and --version", async () => {
    const nouns = new Set(["agent", "approval", "audit", "bridge", "chat", "label", "data", "email", "feedback", "funnel", "google", "granola",
      "notion", "rule", "service", "token", "trust", "vault", "web", "whatsapp"]);
    for (const line of NEW_SYNTAX.trim().split("\n")) {
      const [first, second] = line.trim().split(" ");
      if (["setup", "uninstall", "doctor", "help", "--version"].includes(first!)) continue;
      expect(nouns.has(first!), line).toBe(true);
      // The second word is the action, or a choice of actions such as <allow|deny>.
      expect(second ?? "", line).toMatch(/^(?:[a-z][\w-]*|<[a-z|]+>)$/);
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
    ["connect", "google"], ["connect", "google", "alex", "--reconsent"], ["connect", "gmail"], ["connect", "granola"],
    ["connect", "notion"], ["connect", "whatsapp"], ["granola"], ["notion"], ["funnel", "rotate-token"],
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
