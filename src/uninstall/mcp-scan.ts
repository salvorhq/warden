import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { codexHome, regularTarget, stat, type System } from "./ports.js";
import { ascii, quote, redactSecrets, shellPath } from "./redact.js";

type Entry = { name: string; url?: string; command?: string; project?: string };
type Client = "Claude" | "Codex" | "Cursor" | "Claude Desktop";

function object(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid object.");
  return value as Record<string, unknown>;
}

function jsonEntries(text: string, projects: boolean): Entry[] {
  const top = object(JSON.parse(text));
  const entries: Entry[] = [];
  function add(servers: unknown, project?: string) {
    for (const [name, value] of Object.entries(object(servers))) {
      const { url, command } = object(value);
      entries.push({ name, project, url: typeof url === "string" ? url : undefined,
        command: typeof command === "string" ? command : undefined });
    }
  }
  add(top.mcpServers);
  if (projects) {
    for (const [dir, value] of Object.entries(object(top.projects))) add(object(value).mcpServers, dir);
  }
  return entries;
}

// Read direct fields only. Do not search nested tables, args, env or headers for values.
function tomlEntries(text: string) {
  let check = false;
  let inline = false;
  const entries: Entry[] = [];
  let server: Entry | undefined;
  const decode = (word: string): string => word.startsWith('"') ? JSON.parse(word) : word.slice(1, -1);
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      server = undefined;
      inline = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/.test(line);
      if (inline) continue;
      const header = /^\s*\[\s*mcp_servers\s*\.\s*([\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/.exec(line);
      if (header) {
        const name = header[1]!;
        server = { name: /^["']/.test(name) ? decode(name) : name };
        entries.push(server);
      } else if (/^\s*\[\s*mcp_servers\b/.test(line) && !/^\s*\[\s*mcp_servers\s*\.[^.\]]+\.[^\]]+\]/.test(line)) {
        check = true;
      }
    } else if (inline && !/^\s*(#|$)/.test(line)) {
      const row = /^\s*([\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')\s*=\s*\{(.*)\}\s*(?:#.*)?$/.exec(line);
      if (!row) { check = true; continue; }
      const key = row[1]!;
      const entry: Entry = { name: /^["']/.test(key) ? decode(key) : key };
      entries.push(entry);
      // A complex table can still identify Warden by name. Flag anything we cannot verify.
      const field = /^\s*(url|command)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(,|$)/.exec(row[2]!);
      if (field) entry[field[1] as "url" | "command"] = decode(field[2]!);
      if (!field || field[3]) check = true;
    } else if (server) {
      const field = /^\s*(url|command)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
      if (field) server[field[1] as "url" | "command"] = decode(field[2]!);
      else if (/^\s*(url|command)\s*=/.test(line)) check = true;
    }
  }
  return { entries, check };
}

function report(s: System, file: string, client: Client, entry: Entry): string[] {
  const { name, project, command } = entry;
  const url = entry.url && URL.canParse(entry.url) ? new URL(entry.url) : undefined;
  if (!/warden/i.test(name) && !(url?.port === "7410" && url.pathname === "/mcp")) return [];
  const scope = project === undefined ? "user" : `local (${project})`;
  const lines = [`${file} (${client}, ${scope}) server ${name}`];
  if (command) {
    const executable = command.trim().split(/\s+/, 1)[0]!;
    lines.push(`command: ${basename(executable)} (arguments not shown)`);
  } else if (url?.hostname) {
    const path = ["/mcp", "/warden"].includes(url.pathname) ? url.pathname : "/(path not shown)";
    lines.push(`${url.protocol}//${url.host}${path}`);
  }
  const arg = quote(ascii(redactSecrets(name)));
  if (client === "Claude") {
    const cd = project === undefined ? "" : `cd ${shellPath(ascii(redactSecrets(project)), s.home)} && `;
    lines.push(`${cd}claude mcp remove ${arg} --scope ${project === undefined ? "user" : "local"}`);
  } else if (client === "Codex") lines.push(`codex mcp remove ${arg}`);
  else lines.push(`Delete entry ${name} from ${file} by hand.`);
  return lines;
}

export function clientFiles(s: System): [Client, string][] {
  return [
    ["Claude", join(s.home, ".claude.json")],
    ["Cursor", join(s.home, ".cursor/mcp.json")],
    ["Claude Desktop", join(s.home, s.platform === "darwin" ? "Library/Application Support" : ".config",
      "Claude/claude_desktop_config.json")],
    ["Codex", join(codexHome(s), "config.toml")],
  ];
}

export function scanClients(s: System): string[] {
  const lines: string[] = [];
  for (const [client, file] of clientFiles(s)) {
    try {
      if (!stat(file)) continue;
      const target = regularTarget(file);
      if (!target || stat(target)!.size > 5 * 1024 * 1024) throw new Error("Cannot read.");
      const text = readFileSync(target, "utf8");
      const { entries, check } = client === "Codex" ? tomlEntries(text)
        : { entries: jsonEntries(text, client === "Claude"), check: false };
      if (check) lines.push(`could not read ${file}, check it by hand`);
      for (const entry of entries) lines.push(...report(s, file, client, entry));
    } catch {
      lines.push(`could not read ${file}, check it by hand`);
    }
  }
  return lines.map(line => ascii(redactSecrets(line)));
}
