import { enableMemoryInConfig } from "./helpers.js";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { initHome, runCli } from "../src/cli.js";
import { MACHINE_ID_FILE } from "../src/memory/machine.js";

// the owner CLI on a temp HOME and a temp WARDEN_HOME (test/setup.ts). Fictional data only.

const out: string[] = [];
const err: string[] = [];
const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
const run = async (...argv: string[]) => {
  out.length = 0;
  err.length = 0;
  const code = await runCli(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const home = () => process.env.HOME!;
const write = (rel: string, text: string) => {
  const path = join(home(), rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const MEM = ".claude/projects/-Users-alex-code-demo/memory/MEMORY.md";

beforeAll(async () => {
  initHome({ name: "Alex", noTailscale: true }, { out: () => {}, err: () => {} });
  enableMemoryInConfig();
});
afterEach(() => {
  for (const dir of [".claude", ".codex", ".grok"]) rmSync(join(home(), dir), { recursive: true, force: true });
});

describe("memory owner commands (correct, forget, resume)", () => {
  it("status shows the stable machine and the health of each source", async () => {
    write(MEM, "- demo deploys with make ship\n");
    write(".grok/rules/00-style.md", "- short answers\n");
    expect((await run("memory", "scan")).code).toBe(0);
    const s = await run("memory", "status");
    expect(s.code).toBe(0);
    const id = readFileSync(join(process.env.WARDEN_HOME!, MACHINE_ID_FILE), "utf8").trim();
    expect(statSync(join(process.env.WARDEN_HOME!, MACHINE_ID_FILE)).mode & 0o777).toBe(0o600);
    expect(s.out).toContain(`(${id})`);
    expect(s.out).toMatch(/claude-code: ok seen 1, captured 1/);
    expect(s.out).toMatch(/grok-build: ok seen 1, captured 1/);
    expect(s.out).toMatch(/codex-sessions: off/);
    expect(s.out).toMatch(/muse-code: unsupported/);
    expect(s.out).toMatch(/last healthy scan 20\d\d-/);
    expect(s.out).not.toContain("make ship");
  });

  it("list, show, history --diff, correct and export cover the inspection loop", async () => {
    const path = write(MEM, "- demo deploys with make ship\n");
    await run("memory", "scan");
    writeFileSync(path, "- demo deploys with make release\n- tests use vitest\n");
    await run("memory", "scan");
    const list = await run("memory", "list", "--project", "demo");
    expect(list.code).toBe(0);
    const id = /#(\d+) current/.exec(list.out)![1]!;
    expect(list.out).toContain(`claude-code/notes  -Users-alex-code-demo  ${MEM}`);
    expect(list.out).toContain("version 2");
    expect((await run("memory", "list", "--project", "demo", "--include-history")).out).toContain("1 older");
    expect((await run("memory", "list", "--project", "nothing-like-this")).out).toBe("No memory items match.");
    const show = await run("memory", "show", id);
    expect(show.out).toContain("- demo deploys with make release");
    const history = await run("memory", "history", id, "--diff");
    expect(history.out).toMatch(/v2 \(#\d+\) edit\s+current/);
    expect(history.out).toMatch(/v1 \(#\d+\) add\s+superseded/);
    expect(history.out).toContain("- - demo deploys with make ship");
    expect(history.out).toContain("+ - demo deploys with make release");
    const correct = await run("memory", "correct", id, "--note", "Release is right since November.");
    expect(correct.out).toMatch(/Added owner note #\d+\. Audit entry \d+\. The captured text and the source file did not change\./);
    expect(readFileSync(path, "utf8")).toBe("- demo deploys with make release\n- tests use vitest\n");
    expect((await run("memory", "show", id)).out).toContain("owner note #");
    expect((await run("memory", "list")).out).toContain("owner-corrected");
    const file = join(process.env.WARDEN_HOME!, "export.json");
    rmSync(file, { force: true });
    expect((await run("memory", "export", "--include-history", "--out", file)).code).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const data = JSON.parse(readFileSync(file, "utf8")) as { format: string; items: Array<{ history: unknown[]; notes: unknown[] }> };
    expect(data.format).toBe("warden-memory-export-v1");
    expect(data.items[0]!.history).toHaveLength(1);
    expect(data.items[0]!.notes).toHaveLength(1);
    // An export never overwrites a file.
    expect((await run("memory", "export", "--out", file)).code).toBe(1);
  });

  it("forget says what it changes and what it does not, and resume brings a path back", async () => {
    write(".claude/rules/leak.md", "- fictional leftover zebra-moss-41\n");
    await run("memory", "scan");
    const f = await run("memory", "forget", "--path", ".claude/rules/leak.md", "--reason", "fictional");
    expect(f.code).toBe(0);
    expect(f.out).toContain("Warden will not capture .claude/rules/leak.md again until you run warden memory resume");
    expect(f.out).toContain("This changes Warden's copy only. The source file, backups (such as Time Machine) and other copies keep the text.");
    expect(f.out).not.toMatch(/permanent|erased for good/i);
    write(".claude/rules/leak.md", "- fictional leftover zebra-moss-41, edited\n");
    expect((await run("memory", "scan")).out).toContain("forgotten 1");
    expect((await run("memory", "resume", "--path", ".claude/rules/leak.md", "--reason", "clean now")).out).toContain("captures .claude/rules/leak.md again");
    expect((await run("memory", "scan")).out).toMatch(/captured 1/);
    const m = await run("memory", "forget", "--match", "zebra-moss-41", "--reason", "fictional");
    expect(m.out).toContain("Later captures and later owner notes lose the same text before Warden stores them.");
    write(".claude/rules/other.md", "- fictional other line\n");
    await run("memory", "scan");
    const version = /#(\d+) add\s+v1 claude-code\/rules \.claude\/rules\/other\.md/.exec((await run("memory", "status", "--recent", "5")).out)![1]!;
    const byId = await run("memory", "forget", "--id", version, "--reason", "fictional");
    expect(byId.out).toContain("Warden will not store this exact content again. An edit of the file makes a new version with the same text.");
  });

  it("duplicate proposals are off by default and a dry run sends nothing", async () => {
    write(".claude/rules/a.md", "- The demo project package manager is pnpm for installs\n");
    write(".codex/AGENTS.md", "- The demo project package manager is npm for installs\n");
    await run("memory", "scan");
    const off = await run("memory", "dedup", "propose");
    expect(off.code).toBe(1);
    expect(off.err).toContain("Duplicate proposals are off. They send redacted memory text to OpenRouter (Jev).");
    const dry = await run("memory", "dedup", "propose", "--dry-run");
    expect(dry.out).toMatch(/dry run: \d+ items, \d+ claims, 1 pairs would go to Jev\. Nothing was sent\./);
    expect((await run("memory", "dedup", "list")).out).toBe("No proposals.");
  });
});

// B1, B2: review fixes on PR 38. Fictional data only.
describe("warden memory forget after a match rule (B1) and owner notes (B2)", () => {
  const itemOf = async (rel: string) => /#(\d+) \S+.*\n?/.exec((await run("memory", "list")).out.split("\n").find((l) => l.endsWith(`  ${rel}`))!)![1]!;

  it("forget --path works after a --match forget, with and without --dry-run, and the owner views still work", async () => {
    write(".claude/rules/b1-secret.md", "- fictional token kestrel-basalt-93\n");
    write(".claude/rules/b1-path.md", "- fictional path-only line\n");
    await run("memory", "scan");
    expect((await run("memory", "forget", "--match", "kestrel-basalt-93", "--reason", "fictional")).code).toBe(0);
    const dry = await run("memory", "forget", "--path", ".claude/rules/b1-path.md", "--dry-run");
    expect(dry.err).toBe("");
    expect(dry.code).toBe(0);
    expect(dry.out).toBe("dry run: would redact 1 match in 1 version of 1 file, and 0 owner notes. Nothing changed.");
    const real = await run("memory", "forget", "--path", ".claude/rules/b1-path.md", "--reason", "fictional");
    expect(real.err).toBe("");
    expect(real.code).toBe(0);
    expect(real.out).toContain("Warden will not capture .claude/rules/b1-path.md again");
    // A second path forget checks the path rules again.
    expect((await run("memory", "forget", "--path", ".claude/rules/b1-path.md", "--reason", "again")).code).toBe(0);
    const id = await itemOf(".claude/rules/b1-secret.md");
    for (const argv of [["list"], ["list", "--include-forgotten"], ["show", id], ["history", id], ["status"], ["export"], ["resume", "--path", ".claude/rules/b1-path.md", "--reason", "back"]]) {
      const r = await run("memory", ...argv);
      expect(r.err, argv.join(" ")).toBe("");
      expect(r.code, argv.join(" ")).toBe(0);
      expect(r.out).not.toContain("kestrel-basalt-93");
    }
  });

  it("forget --match redacts an owner note that repeats the text, and a later note loses it too", async () => {
    write(".claude/rules/b2-note.md", "- fictional deploy uses token otter-slate-58\n");
    await run("memory", "scan");
    const id = await itemOf(".claude/rules/b2-note.md");
    expect((await run("memory", "correct", id, "--note", "The token otter-slate-58 is for staging only.")).code).toBe(0);
    const dry = await run("memory", "forget", "--match", "otter-slate-58", "--dry-run");
    expect(dry.out).toBe("dry run: would redact 1 match in 1 version of 1 file, and 1 owner note. Nothing changed.");
    expect((await run("memory", "show", id)).out).toContain("otter-slate-58");
    const f = await run("memory", "forget", "--match", "otter-slate-58", "--reason", "fictional");
    expect(f.code).toBe(0);
    expect(f.out).toMatch(/redacted 1 match in 1 version of 1 file, and 1 owner note \(ids \d+\) \(note ids \d+\)\./);
    for (const argv of [["show", id], ["show", id, "--json"], ["history", id], ["list", "--json"], ["export", "--include-history", "--include-forgotten"]]) {
      const r = await run("memory", ...argv);
      expect(r.code).toBe(0);
      expect(r.out, argv.join(" ")).not.toContain("otter-slate-58");
    }
    expect((await run("memory", "show", id)).out).toContain("The token [REDACTED:forgotten] is for staging only.");
    const again = await run("memory", "correct", id, "--note", "Never use otter-slate-58 in prod.");
    expect(again.code).toBe(0);
    expect(again.out).toContain("Warden removed 1 forgotten text from the note before it stored the note.");
    expect((await run("memory", "show", id)).out).not.toContain("otter-slate-58");
  });

  it("forget --path and --id reach the notes on the forgotten path or version, and say what stays", async () => {
    write(".claude/rules/b2-path.md", "- fictional path note target\n");
    write(".claude/rules/b2-id.md", "- fictional id note target\n");
    await run("memory", "scan");
    const pathId = await itemOf(".claude/rules/b2-path.md");
    const idId = await itemOf(".claude/rules/b2-id.md");
    await run("memory", "correct", pathId, "--note", "fictional note on the path item");
    const version = /\(#(\d+)\)/.exec((await run("memory", "show", idId)).out)![1]!;
    await run("memory", "correct", idId, "--note", "fictional note on the version", "--version", version);
    await run("memory", "correct", idId, "--note", "fictional note on the whole item");
    expect((await run("memory", "forget", "--path", ".claude/rules/b2-path.md", "--dry-run")).out).toContain("and 1 owner note.");
    expect((await run("memory", "forget", "--path", ".claude/rules/b2-path.md", "--reason", "fictional")).out).toContain("and 1 owner note");
    expect((await run("memory", "show", pathId)).out).not.toContain("fictional note on the path item");
    const dry = await run("memory", "forget", "--id", version, "--dry-run");
    expect(dry.out).toContain("and 1 owner note.");
    const residual = "Owner notes on these items that do not name a forgotten version did not change. To remove a text from them, forget the text with --match.";
    expect(dry.out).toContain(residual);
    const byId = await run("memory", "forget", "--id", version, "--reason", "fictional");
    expect(byId.out).toContain(residual);
    const show = (await run("memory", "show", idId)).out;
    expect(show).not.toContain("fictional note on the version");
    expect(show).toContain("fictional note on the whole item");
    expect((await run("memory", "correct", idId, "--note", "x", "--version", version)).err).toContain("is forgotten");
    expect((await run("memory", "correct", pathId, "--note", "x")).err).toContain("Warden forgot .claude/rules/b2-path.md");
  });

  it("forget --path with --match says that the match rule is for all files", async () => {
    write(".claude/rules/b2-scope.md", "- fictional scope word plover-tin-22\n");
    await run("memory", "scan");
    const dry = await run("memory", "forget", "--path", ".claude/rules/b2-scope.md", "--match", "plover-tin-22", "--dry-run");
    expect(dry.out).toContain("The match rule applies to all files and all owner notes, not only to .claude/rules/b2-scope.md.");
    const f = await run("memory", "forget", "--path", ".claude/rules/b2-scope.md", "--match", "plover-tin-22", "--reason", "fictional");
    expect(f.out).toContain("The match rule applies to all files and all owner notes, not only to .claude/rules/b2-scope.md.");
  });
});
