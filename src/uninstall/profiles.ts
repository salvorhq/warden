import { closeSync, constants, copyFileSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientFiles } from "./mcp-scan.js";
import { codexHome, regularTarget, stat, type System } from "./ports.js";

export interface Edit {
  path: string;
  target: string;
  backup: string;
  before: string;
  after: string;
  removed: string[];
}

function stripProfile(text: string, removed: string[]): string {
  const kept: string[] = [];
  let remaining = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const body = line.replace(/\r?\n$/, "");
    if (body.trim() === "# Added by the Warden installer") {
      if (/^\r?\n$/.test(kept.at(-1) ?? "")) {
        kept.pop();
        removed.push("");
      }
      removed.push(body);
      remaining = 2;
    } else if (remaining && /^(?:export PATH="[^"]+:\$PATH"|fish_add_path \S.*)$/.test(body)) {
      // A user line with the installer shape in either of the first two slots is indistinguishable.
      removed.push(body);
      remaining--;
    } else {
      remaining = 0;
      kept.push(line);
    }
  }
  return kept.join("");
}

function stripRules(text: string): string | undefined {
  let start: number | undefined;
  let previous = 0;
  let result = "";
  for (const match of text.matchAll(/<!-- warden:(start|end) -->/g)) {
    if (match[1] === "start") {
      if (start !== undefined) return undefined;
      start = match.index;
    } else {
      if (start === undefined) return undefined;
      result += text.slice(previous, start);
      previous = match.index + match[0].length;
      // Only collapse blank lines at the join.
      const left = result.match(/(?:\r?\n)+$/)?.[0] ?? "";
      const right = text.slice(previous).match(/^(?:\r?\n)+/)?.[0] ?? "";
      const breaks = (left + right).match(/\r?\n/g) ?? [];
      if (breaks.length > 2) {
        result = result.slice(0, result.length - left.length) + breaks.slice(0, 2).join("");
        previous += right.length;
      }
      start = undefined;
    }
  }
  if (start !== undefined) return undefined;
  if (!previous) return text;
  result += text.slice(previous);
  return result.trim() ? result : "";
}

export function planEdits(s: System, warnings: string[], failures: string[], databases: string[]): Edit[] {
  const clients = clientFiles(s).flatMap(([, file]) => {
    try {
      const target = regularTarget(file);
      return target ? [stat(target)!] : [];
    } catch { return []; } // The report-only scan reports inaccessible files.
  });
  const profiles = [".bashrc", ".zshrc", ".config/fish/config.fish", ".profile", ".bash_profile", ".zprofile"];
  const rules = [join(s.home, ".claude/CLAUDE.md"), join(codexHome(s), "AGENTS.md"), join(codexHome(s), "AGENTS.override.md")];
  const edits: Edit[] = [];
  for (const path of [...profiles.map(name => join(s.home, name)), ...rules]) {
    try {
      if (!stat(path)) continue;
      const target = regularTarget(path);
      if (!target) { warnings.push(`Skipped ${path}. It is not a regular file.`); continue; }
      if (edits.some(edit => edit.target === target)) continue;
      const entry = stat(target)!;
      if (databases.includes(target) || clients.some(file => entry.dev === file.dev && entry.ino === file.ino)) {
        warnings.push(`Skipped ${path}. The target is a database or MCP config file.`);
        continue;
      }
      // Latin-1 maps each byte to one character, including non-UTF-8 shell text.
      const before = readFileSync(target, "latin1");
      const removed: string[] = [];
      const after = rules.includes(path) ? stripRules(before) : stripProfile(before, removed);
      if (after === undefined) { warnings.push(`Unbalanced Warden markers in ${path}. Kept the file.`); continue; }
      if (before === after) continue;
      let backup = path + ".warden-bak";
      for (let n = 1; stat(backup); n++) backup = path + ".warden-bak." + n;
      edits.push({ path, target, backup, before, after, removed });
    } catch {
      failures.push(`Cannot inspect ${path}.`);
    }
  }
  return edits;
}

export function applyEdit(edit: Edit): void {
  const { path, target, before, after, backup } = edit;
  if (regularTarget(path) !== target || readFileSync(target, "latin1") !== before) throw new Error("File changed.");
  copyFileSync(target, backup, constants.COPYFILE_EXCL);
  const fd = openSync(target, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
  try { writeFileSync(fd, after, "latin1"); }
  finally { closeSync(fd); }
}
