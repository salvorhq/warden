import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/check-hosted-imports.mjs", import.meta.url));
interface Finding { file: string; line: number; message: string; chain: string[] }
const load = async () => await import(new URL("../../scripts/check-hosted-imports.mjs", import.meta.url).href) as {
  checkGraph(entries: string[], o: { root: string; transportDefaults?: readonly string[] }): { files: string[]; findings: Finding[] };
  run(argv: string[], o: { root: string; log: (s: string) => void; error: (s: string) => void }): number;
};

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A small fixture tree: path -> text. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "warden-hosted-imports-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("check-hosted-imports", () => {
  it("passes a clean graph and follows relative, re-export and package imports", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'export { a } from "./a.js";\nimport "./side.js";\nimport { b } from "pkg/sub";\nexport const c = b;\n',
      "src/a.ts": 'import { createHash } from "node:crypto";\nexport const a = createHash;\n',
      "src/side.ts": "export {};\n",
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", exports: { "./sub": { import: "./sub.js", require: "./sub.cjs" } } }),
      "node_modules/pkg/sub.js": 'export { b } from "./inner.js";\n',
      "node_modules/pkg/inner.js": "export const b = 1;\n",
    });
    const result = checkGraph(["src/entry.ts"], { root });
    expect(result.findings).toEqual([]);
    expect(result.files).toEqual(["node_modules/pkg/inner.js", "node_modules/pkg/sub.js", "src/a.ts", "src/entry.ts", "src/side.ts"]);
  });

  it("fails on each forbidden builtin, package and local-only file, with the chain", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'import "./a.js";\nimport "./extract/run.js";\nimport "./messages/whatsapp.js";\nimport "./ports/local.js";\nimport "./db.js";\n',
      "src/a.ts": 'import { spawn } from "node:child_process";\nimport net from "net";\nimport "node:readline";\nimport { Worker } from "node:worker_threads";\nimport Database from "better-sqlite3";\nexport { spawn, net, Worker, Database };\n',
      "src/extract/run.ts": "export {};\n",
      "src/messages/whatsapp.ts": "export {};\n",
      "src/ports/local.ts": "export {};\n",
      "src/db.ts": "export {};\n",
    });
    const messages = checkGraph(["src/entry.ts"], { root }).findings.map((f) => `${f.file}: ${f.message}`).sort();
    expect(messages).toEqual([
      "src/a.ts: imports better-sqlite3",
      "src/a.ts: imports node:child_process",
      "src/a.ts: imports node:net",
      "src/a.ts: imports node:readline",
      "src/a.ts: imports node:worker_threads",
      "src/db.ts: reaches a local-only module (src/db.ts)",
      "src/extract/run.ts: reaches a local-only module (src/extract/)",
      "src/messages/whatsapp.ts: reaches a local-only module (src/messages/whatsapp*)",
      "src/ports/local.ts: reaches a local-only module (src/ports/local.ts)",
    ]);
    const via = checkGraph(["src/entry.ts"], { root }).findings.find((f) => f.message === "imports node:child_process")!;
    expect(via.chain).toEqual(["src/entry.ts", "src/a.ts"]);
  });

  it("ignores type-only imports and type positions, and follows dynamic imports", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": [
        'import type Database from "better-sqlite3";',
        'import { type ChildProcess } from "node:child_process";',
        'export type { Socket } from "node:net";',
        'export type T = typeof import("./extract/run.js");',
        'export const later = () => import("./lazy.js");',
        "export type X = Database | ChildProcess;",
      ].join("\n"),
      "src/lazy.ts": 'export { spawn } from "node:child_process";\n',
    });
    const findings = checkGraph(["src/entry.ts"], { root }).findings;
    expect(findings.map((f) => `${f.file}: ${f.message}`)).toEqual(["src/lazy.ts: imports node:child_process"]);
  });

  it("fails closed on an import it cannot follow and on a computed dynamic import", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'import "./missing.js";\nimport "not-installed";\nconst name = "x";\nexport const f = () => import(name);\n',
    });
    const messages = checkGraph(["src/entry.ts"], { root }).findings.map((f) => f.message).sort();
    expect(messages).toEqual(['a dynamic import with a specifier that is not a string literal', 'cannot resolve "./missing.js"', 'cannot resolve "not-installed"']);
  });

  it("follows a package into its own imports", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'import "pkg";\n',
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", main: "index.js" }),
      "node_modules/pkg/index.js": 'const cp = require("child_process");\nmodule.exports = cp;\n',
    });
    expect(checkGraph(["src/entry.ts"], { root }).findings.map((f) => `${f.file}: ${f.message}`)).toEqual(["node_modules/pkg/index.js: imports node:child_process"]);
  });

  it("exits 0 on the repo hosted entry and 1 on src/app.ts", () => {
    const ok = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/^check-hosted-imports: OK/);
    const bad = spawnSync(process.execPath, [script, "src/app.ts"], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("src/extract/");
  }, /^(true|1)$/i.test(process.env.CI ?? "") ? 45_000 : undefined);
});

const allowFile = (entries: unknown[]) => JSON.stringify({ entries });
const entry = (file: string, allow: string[]) => ({ file, allow, reason: "a fixture adapter", tracking: "replace through port in Stream 2 or later" });
const messagesOf = (findings: Finding[]) => findings.map((f) => `${f.file}: ${f.message}`).sort();

describe("check-hosted-imports: loads that the graph cannot see", () => {
  it.each([
    ["process.getBuiltinModule with a literal", 'export const cp = process.getBuiltinModule("node:child_process");\n', "process.getBuiltinModule"],
    ["process.getBuiltinModule with a computed name", 'const name = "fs";\nexport const fs = globalThis.process.getBuiltinModule(name);\n', "process.getBuiltinModule"],
    ["getBuiltinModule through an element access", 'export const fs = process["getBuiltinModule"]("fs");\n', "process.getBuiltinModule"],
    ["a computed member of process", 'const key = "getBuiltin" + "Module";\nexport const m = (process as any)[key];\n', "computed member of process"],
    ["createRequire", 'import { createRequire } from "node:module";\nconst r = createRequire(import.meta.url);\nexport const cp = r("child_process");\n', "createRequire"],
    ["a require with a computed argument", 'declare const require: (id: string) => unknown;\nconst name = "child_process";\nexport const cp = require(name);\n', "argument that is not a string literal"],
    ["globalThis.require", 'const r = (globalThis as any).require;\nexport const cp = r("child_process");\n', "globalThis.require"],
    ["module.require", 'declare const module: { require(id: string): unknown };\nexport const cp = module.require("child_process");\n', "module.require"],
    ["require as a value", 'declare const require: (id: string) => unknown;\nconst r = require;\nexport const cp = r("child_process");\n', "require as a value"],
    ["a require call with two arguments", 'declare const require: (...a: string[]) => unknown;\nexport const cp = require("a", "b");\n', "without exactly one argument"],
  ])("fails on %s", async (_name, text, expected) => {
    const { checkGraph } = await load();
    const root = tree({ "src/entry.ts": 'import "./a.js";\n', "src/a.ts": text });
    const findings = checkGraph(["src/entry.ts"], { root }).findings;
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.file === "src/a.ts")).toBe(true);
    expect(findings.map((f) => f.message).join("\n")).toContain(expected);
  });

  it("does not flag typeof require, require.resolve or a property that is named require", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'declare const require: { resolve(id: string): string };\nexport const has = typeof require === "function";\nexport const where = () => require.resolve("x");\nexport const o = { require: 1 };\nexport const v = o.require;\n',
    });
    expect(checkGraph(["src/entry.ts"], { root }).findings).toEqual([]);
  });

  it("fails on each new forbidden builtin, also with a subpath", async () => {
    const { checkGraph } = await load();
    const names = ["fs", "dgram", "cluster", "repl", "inspector", "tty", "vm", "http", "http2", "https", "tls"];
    const root = tree({
      "src/entry.ts": 'import "./a.js";\n',
      "src/a.ts": [...names.map((name) => `import "node:${name}";`), 'import "fs/promises";', 'import "node:fs/promises";'].join("\n"),
    });
    expect(messagesOf(checkGraph(["src/entry.ts"], { root }).findings)).toEqual(
      [...names.map((name) => `src/a.ts: imports node:${name}`), "src/a.ts: imports node:fs", "src/a.ts: imports node:fs"].sort());
  });
});

describe("check-hosted-imports: the allow list", () => {
  it("passes a listed file and fails a file that is not listed", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "scripts/hosted-graph-allow.json": allowFile([entry("src/vault.ts", ["node:fs"]), entry("src/flow.ts", ["node:http"])]),
      "src/entry.ts": 'import "./vault.js";\nimport "./flow.js";\nimport "./other.js";\n',
      "src/vault.ts": 'import { readFileSync } from "node:fs";\nexport const r = readFileSync;\n',
      "src/flow.ts": 'import { createServer } from "node:http";\nexport const s = createServer;\n',
      "src/other.ts": 'import { readFileSync } from "fs";\nimport "node:http";\nexport const r = readFileSync;\n',
    });
    expect(messagesOf(checkGraph(["src/entry.ts"], { root }).findings)).toEqual(["src/other.ts: imports node:fs", "src/other.ts: imports node:http"]);
  });

  it("allows only what the entry names: node:fs does not allow node:http", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "scripts/hosted-graph-allow.json": allowFile([entry("src/a.ts", ["node:fs"])]),
      "src/entry.ts": 'import "./a.js";\n',
      "src/a.ts": 'import "node:fs";\nimport "node:http";\n',
    });
    expect(messagesOf(checkGraph(["src/entry.ts"], { root }).findings)).toEqual(["src/a.ts: imports node:http"]);
  });

  it("fails on a stale entry: a file that is not reached, or a key that is no longer used", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "scripts/hosted-graph-allow.json": allowFile([entry("src/gone.ts", ["node:fs"]), entry("src/a.ts", ["node:fs", "fs.watch"])]),
      "src/entry.ts": 'import "./a.js";\n',
      "src/a.ts": 'import { readFileSync } from "node:fs";\nexport const r = readFileSync;\n',
      "src/gone.ts": 'import "node:fs";\n',
    });
    expect(messagesOf(checkGraph(["src/entry.ts"], { root }).findings)).toEqual([
      "scripts/hosted-graph-allow.json: stale entry: src/a.ts no longer needs fs.watch",
      "scripts/hosted-graph-allow.json: stale entry: src/gone.ts is not reached from the hosted entry",
    ]);
  });

  it("refuses an entry for a context root file, for a builtin that cannot be allowed, and an entry with no reason", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "scripts/hosted-graph-allow.json": allowFile([
        entry("src/tenant-context.ts", ["node:fs"]),
        entry("src/a.ts", ["node:child_process"]),
        { file: "src/b.ts", allow: ["node:fs"] },
      ]),
      "src/hosted-entry.ts": 'import "./tenant-context.js";\nimport "./a.js";\nimport "./b.js";\n',
      "src/tenant-context.ts": 'import "node:fs";\n',
      "src/a.ts": 'import "node:child_process";\n',
      "src/b.ts": 'import "node:fs";\n',
    });
    const messages = messagesOf(checkGraph(["src/hosted-entry.ts"], { root }).findings);
    expect(messages).toContain("src/tenant-context.ts: imports node:fs");
    expect(messages).toContain("src/a.ts: imports node:child_process");
    expect(messages).toContain("src/b.ts: imports node:fs");
    expect(messages.filter((m) => m.startsWith("scripts/hosted-graph-allow.json"))).toEqual([
      "scripts/hosted-graph-allow.json: entry 0 (src/tenant-context.ts): a context root file cannot be on the allow list",
      "scripts/hosted-graph-allow.json: entry 1 (src/a.ts) allows node:child_process, which the allow list cannot allow",
      "scripts/hosted-graph-allow.json: entry 2 (src/b.ts) needs a reason and a tracking note",
    ]);
  });

  it("fails closed on an allow list that is not valid JSON", async () => {
    const { checkGraph } = await load();
    const root = tree({ "scripts/hosted-graph-allow.json": "{ not json", "src/entry.ts": "export {};\n" });
    expect(checkGraph(["src/entry.ts"], { root }).findings[0]!.message).toMatch(/^cannot read the allow list/);
  });

  it("flags fs.watch and fs.watchFile in each import form, unless the entry lists fs.watch", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "scripts/hosted-graph-allow.json": allowFile([
        entry("src/named.ts", ["node:fs"]), entry("src/alias.ts", ["node:fs"]), entry("src/space.ts", ["node:fs"]),
        entry("src/listed.ts", ["node:fs", "fs.watch"]),
      ]),
      "src/entry.ts": 'import "./named.js";\nimport "./alias.js";\nimport "./space.js";\nimport "./listed.js";\n',
      "src/named.ts": 'import { watch } from "node:fs";\nexport const w = () => watch(".", () => {});\n',
      "src/alias.ts": 'import { watchFile as follow } from "fs";\nexport const w = () => follow(".", () => {});\n',
      "src/space.ts": 'import * as fs from "node:fs";\nexport const w = () => fs.watch(".");\n',
      "src/listed.ts": 'import { watch } from "node:fs";\nexport const w = () => watch(".");\n',
    });
    expect(messagesOf(checkGraph(["src/entry.ts"], { root }).findings)).toEqual([
      "src/alias.ts: calls fs.watch or fs.watchFile, and scripts/hosted-graph-allow.json does not list it",
      "src/named.ts: calls fs.watch or fs.watchFile, and scripts/hosted-graph-allow.json does not list it",
      "src/space.ts: calls fs.watch or fs.watchFile, and scripts/hosted-graph-allow.json does not list it",
    ]);
  });

  it("the repo allow list names each file with a reason and the tracking note", async () => {
    const { readFileSync } = await import("node:fs");
    const list = JSON.parse(readFileSync(fileURLToPath(new URL("../../scripts/hosted-graph-allow.json", import.meta.url)), "utf8")) as { entries: Array<{ file: string; reason: string; tracking: string }> };
    expect(list.entries.length).toBeGreaterThan(0);
    for (const item of list.entries) {
      expect(item.reason.length, item.file).toBeGreaterThan(10);
      expect(item.tracking).toBe("replace through port in Stream 2 or later");
    }
    expect(list.entries.map((e) => e.file)).not.toContain("src/tenant-context.ts");
  });
});

describe("check-hosted-imports: every form of getBuiltinModule, createRequire and process", () => {
  it.each([
    ["a destructured getBuiltinModule", 'export const g = (() => { const { getBuiltinModule: g } = process; return g; })();\n', "names getBuiltinModule"],
    ["a destructured createRequire", 'import * as m from "./m.js";\nconst { createRequire: c } = m;\nexport const r = c;\n', "names createRequire"],
    ["getBuiltinModule imported from node:process", 'import { getBuiltinModule } from "node:process";\nexport const cp = getBuiltinModule("node:child_process");\n', "names getBuiltinModule"],
    ["getBuiltinModule re-exported from node:process", 'export { getBuiltinModule } from "node:process";\n', "names getBuiltinModule"],
    ["Reflect.get with the name as a string", 'export const g = Reflect.get(globalThis, "getBuiltinModule");\n', "names getBuiltinModule"],
    ["a string literal of createRequire", 'export const key = "createRequire";\n', "names createRequire"],
    ["a concatenation of literal pieces", 'declare const p: Record<string, unknown>;\nexport const g = p["getBuilt" + "inModule"];\n', "names getBuiltinModule"],
    ["a concatenation after a value piece", 'declare const x: string;\nexport const s = x + "create" + "Require";\n', "names createRequire"],
    ["a template of literal pieces", 'export const s = `getBuilt${"in"}Module`;\n', "names getBuiltinModule"],
    ["a property name", 'export const o = { createRequire: 1 };\n', "names createRequire"],
    ["process read as a value", 'const p = process;\nexport const env = p.env;\n', "reads process as a value"],
    ["process passed to a function", 'export const g = Reflect.get(process, "x");\n', "reads process as a value"],
    ["process in a shorthand property", 'export const o = { process };\n', "reads process as a value"],
    ["globalThis.process read as a value", 'const p = globalThis.process;\nexport const env = p.env;\n', "reads process as a value"],
    ["a computed member of globalThis.process", 'declare const k: string;\nexport const m = globalThis.process[k];\n', "computed member of process"],
  ])("fails on %s", async (_name, text, expected) => {
    const { checkGraph } = await load();
    const root = tree({ "src/entry.ts": 'import "./a.js";\n', "src/a.ts": text, "src/m.ts": "export const createRequire_ = 1;\n" });
    const findings = checkGraph(["src/entry.ts"], { root }).findings;
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.file === "src/a.ts")).toBe(true);
    expect(findings.map((f) => f.message).join("\n")).toContain(expected);
  });

  it("does not flag process.env, process[\"env\"], typeof process, a type position, or a local named process", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": [
        "export const a = process.env.HOME;",
        'export const b = process["env"];',
        'export const c = typeof process === "object";',
        "export type T = typeof process;",
        "export const d = globalThis.process.env;",
        "export function e(process: { env: unknown }) { return process.env; }",
        'export const f = "getBuiltin";',
      ].join("\n"),
    });
    expect(checkGraph(["src/entry.ts"], { root }).findings).toEqual([]);
  });

  it("fails on node:module and module in each import form", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'import "./a.js";\n',
      "src/a.ts": 'import Module from "node:module";\nimport * as m from "module";\nexport const load = (Module as any)._load;\nexport { m };\n',
    });
    const messages = messagesOf(checkGraph(["src/entry.ts"], { root }).findings);
    expect(messages.filter((m) => m === "src/a.ts: imports node:module")).toHaveLength(2);
  });
});

describe("check-hosted-imports: re-exports of a forbidden builtin", () => {
  it.each([
    ["export * as x from", 'export * as __fs from "node:fs";\n'],
    ["export * from", 'export * from "fs";\n'],
    ["export { name } from", 'export { watch } from "node:fs";\n'],
    ["a local export of the namespace", 'import * as fs from "node:fs";\nexport { fs };\n'],
    ["a local export with a new name", 'import { readFileSync } from "fs";\nexport { readFileSync as read };\n'],
    ["export default of the module", 'import fs from "node:fs";\nexport default fs;\n'],
  ])("fails on %s, also when the allow list names the file", async (_name, text) => {
    const { checkGraph } = await load();
    const root = tree({
      "scripts/hosted-graph-allow.json": allowFile([entry("src/token-files.ts", ["node:fs"])]),
      "src/entry.ts": 'import "./token-files.js";\nimport "./vault.js";\n',
      "src/token-files.ts": `${text}import { statSync } from "node:fs";\nexport const s = () => statSync(".");\n`,
      "src/vault.ts": "export const v = 1;\n",
    });
    const messages = messagesOf(checkGraph(["src/entry.ts"], { root }).findings);
    expect(messages).toEqual(["src/token-files.ts: re-exports node:fs, which passes it on to modules that scripts/hosted-graph-allow.json does not name"]);
  });

  it("does not count a re-export as a use: an entry for a file that only re-exports is stale", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "scripts/hosted-graph-allow.json": allowFile([entry("src/token-files.ts", ["node:fs"])]),
      "src/entry.ts": 'import { __fs } from "./token-files.js";\nexport const w = () => __fs.watch("/tmp");\n',
      "src/token-files.ts": 'export * as __fs from "node:fs";\n',
    });
    expect(messagesOf(checkGraph(["src/entry.ts"], { root }).findings)).toEqual([
      "scripts/hosted-graph-allow.json: stale entry: src/token-files.ts no longer needs node:fs",
      "src/token-files.ts: re-exports node:fs, which passes it on to modules that scripts/hosted-graph-allow.json does not name",
    ]);
  });

  it("does not flag a re-export of an allowed builtin such as node:crypto", async () => {
    const { checkGraph } = await load();
    const root = tree({ "src/entry.ts": 'export { createHash } from "node:crypto";\nimport * as path from "node:path";\nexport { path };\n' });
    expect(checkGraph(["src/entry.ts"], { root }).findings).toEqual([]);
  });
});

describe("check-hosted-imports: duplicate allow list entries", () => {
  it("makes a second entry for the same file a finding of its own", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "scripts/hosted-graph-allow.json": allowFile([entry("src/a.ts", ["node:fs"]), entry("src/a.ts", ["node:http"])]),
      "src/entry.ts": 'import "./a.js";\n',
      "src/a.ts": 'import { readFileSync } from "node:fs";\nexport const r = readFileSync;\n',
    });
    expect(messagesOf(checkGraph(["src/entry.ts"], { root }).findings)).toEqual([
      "scripts/hosted-graph-allow.json: entry 1 (src/a.ts) is a duplicate of entry 0: one file has one entry, merge them",
    ]);
  });

  it("the repo allow list has one entry for each file", async () => {
    const { readFileSync } = await import("node:fs");
    const list = JSON.parse(readFileSync(fileURLToPath(new URL("../../scripts/hosted-graph-allow.json", import.meta.url)), "utf8")) as { entries: Array<{ file: string }> };
    const files = list.entries.map((e) => e.file);
    expect(new Set(files).size).toBe(files.length);
  });
});

describe("check-hosted-imports: the global fetch (review M11)", () => {
  it.each([
    ["a direct call", 'export const get = (u: string) => fetch(u);\n', "reads the global fetch outside an injected transport"],
    ["fetch as a value", 'export const f = fetch;\n', "reads the global fetch outside an injected transport"],
    ["fetch as an argument", 'declare function use(f: unknown): void;\nuse(fetch);\n', "reads the global fetch outside an injected transport"],
    ["globalThis.fetch", 'export const get = (u: string) => globalThis.fetch(u);\n', "reads globalThis.fetch"],
    ["self.fetch with a literal", 'declare const self: { fetch: typeof fetch };\nexport const f = self["fetch"];\n', "reads self.fetch"],
  ])("fails on %s in a repo file of the graph", async (_name, text, expected) => {
    const { checkGraph } = await load();
    const root = tree({ "src/entry.ts": 'import "./a.js";\n', "src/a.ts": text });
    const findings = checkGraph(["src/entry.ts"], { root }).findings;
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.file === "src/a.ts")).toBe(true);
    expect(findings.map((f) => f.message).join("\n")).toContain(expected);
  });

  it("passes the injected transport: fetchImpl ?? fetch, a parameter default, typeof fetch, and members named fetch", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'import "./a.js";\n',
      "src/a.ts": [
        "export class Api {",
        "  constructor(private readonly o: { fetchImpl?: typeof fetch }) {}",
        "  get(u: string) { return (this.o.fetchImpl ?? fetch)(u); }",
        "  async fetch(id: string) { return id; }",
        "}",
        "export async function profile(u: string, fetchImpl: typeof fetch = fetch) { return fetchImpl(u); }",
        "export const backend = { fetch: async () => null };",
        "export const call = (b: typeof backend) => b.fetch();",
        "export type F = typeof fetch;",
      ].join("\n"),
    });
    // Review round 2 (finding 9): each default sits in a reviewed declaration.
    expect(checkGraph(["src/entry.ts"], { root, transportDefaults: ["src/a.ts#Api.get", "src/a.ts#profile"] }).findings).toEqual([]);
  });

  it("does not check the packages: the rule covers the core files", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'import "pkg";\n',
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", main: "index.js" }),
      "node_modules/pkg/index.js": "module.exports = (u) => fetch(u);\n",
    });
    expect(checkGraph(["src/entry.ts"], { root }).findings).toEqual([]);
  });

  it("the repo hosted graph has no global fetch outside an injected transport", async () => {
    const { checkGraph } = await load();
    const repo = fileURLToPath(new URL("../..", import.meta.url));
    const findings = checkGraph(["src/hosted-entry.ts"], { root: repo }).findings;
    expect(findings.filter((f) => f.message.includes("fetch"))).toEqual([]);
  });
});

describe("check-hosted-imports: the global fetch rule resolves names with the type checker", () => {
  const findingsOf = async (text: string, transportDefaults?: readonly string[]) => {
    const { checkGraph } = await load();
    const root = tree({ "src/entry.ts": 'import "./a.js";\n', "src/a.ts": text });
    return checkGraph(["src/entry.ts"], { root, ...(transportDefaults ? { transportDefaults } : {}) }).findings;
  };

  it.each([
    ["a direct call", "export const get = (u: string) => fetch(u);\n"],
    ["fetch passed as an argument", "declare function use(f: unknown): void;\nuse(fetch);\n"],
    ["fetch bound to a const", "export const f = fetch;\n"],
    ["fetch in a shorthand property", "export const o = { fetch };\n"],
    ["fetch in an array", "export const a = [fetch];\n"],
    ["fetch as the default export", "export default fetch;\n"],
    ["globalThis.fetch", "export const f = globalThis.fetch;\n"],
    ["self.fetch", "export const f = self.fetch;\n"],
    ["global.fetch", "declare var global: typeof globalThis;\nexport const f = global.fetch;\n"],
    ["window.fetch", "export const f = window.fetch;\n"],
    ["globalThis?.fetch", "export const f = globalThis?.fetch;\n"],
    ["globalThis.fetch?.()", "export const get = (u: string) => globalThis.fetch?.(u);\n"],
    ['globalThis["fetch"]', 'export const f = globalThis["fetch"];\n'],
    ["globalThis[`fetch`]", "export const f = globalThis[`fetch`];\n"],
    ["globalThis[k] with a key that is not a literal", "declare const k: string;\nexport const f = (globalThis as any)[k];\n"],
    ["an alias of globalThis", "const g = globalThis;\nexport const f = g.fetch;\n"],
    ["globalThis passed as an argument", "declare function use(g: unknown): void;\nuse(globalThis);\n"],
    ["globalThis.self", "export const s = globalThis.self;\n"],
    ["a global object from a function", "declare function g(): typeof globalThis;\nexport const f = g().fetch;\n"],
    ["a computed member of a global object from a function", "declare function g(): typeof globalThis;\ndeclare const k: \"crypto\";\nexport const f = g()[k];\n"],
    ["const { fetch } = globalThis", "export const { fetch } = globalThis;\n"],
    ["const { fetch: f } = self", "export const { fetch: f } = self;\n"],
    ["destructuring from an alias of globalThis", "declare function g(): typeof globalThis;\nexport const { fetch: f } = g();\n"],
    ['Reflect.get(globalThis, "fetch")', 'export const f = Reflect.get(globalThis, "fetch");\n'],
    ["a default with a name that is not listed (??)", "export const f = (o: { foo?: typeof fetch }) => o.foo ?? fetch;\n"],
    ["a parameter default with a name that is not listed", "export function p(foo: typeof fetch = fetch) { return foo; }\n"],
    ["a default with ||", "declare const fetchImpl: typeof fetch | undefined;\nexport const f = fetchImpl || fetch;\n"],
    ["a default with a conditional", "declare const fetchImpl: typeof fetch | undefined;\nexport const f = fetchImpl ? fetchImpl : fetch;\n"],
    ["fetch with ?? on the left side", "declare const fetchImpl: typeof fetch | undefined;\nexport const f = fetch ?? fetchImpl;\n"],
  ])("fails on %s", async (_name, text) => {
    const findings = await findingsOf(text);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.file === "src/a.ts" && f.line > 0)).toBe(true);
    expect(findings.every((f) => /fetch|globalThis|self/.test(f.message))).toBe(true);
  });

  it.each([
    ["a local const named fetch", 'const fetch = (u: string) => u;\nexport const r = fetch("x");\nexport const o = { fetch };\nexport const a = [fetch];\n'],
    ["a local let named fetch", "let fetch = 1;\nfetch = 2;\nexport const r = fetch;\n"],
    ["a local var named fetch", "var fetch = (u: string) => u;\nexport const r = fetch;\nexport { fetch };\n"],
    ["a function named fetch", "function fetch() { return 1; }\nexport const r = fetch();\nexport default fetch;\n"],
    ["a parameter named fetch", 'export const f = (fetch: (u: string) => void) => fetch("x");\n'],
    ["an import binding named fetch", 'import { fetch } from "./x.js";\nexport const f = fetch;\nexport const r = fetch();\n'],
    ["a class member named fetch", "export class A {\n  fetch() { return 1; }\n  go() { return this.fetch(); }\n}\n"],
    ["an object key named fetch", "export const o = { fetch: 1, ['fetch']: 2 };\n"],
    ["a member fetch of a local object", 'const o = { fetch: (u: string) => u };\nexport const r = o.fetch("x");\nexport const s = o["fetch"];\n'],
    ["a catch variable named fetch", "try { void 0; } catch (fetch) { console.log(fetch); }\n"],
    ["a destructured local named fetch", 'const o = { fetch: (u: string) => u };\nconst { fetch } = o;\nexport const r = fetch("x");\n'],
    ["a destructured local with a new name", "const o = { fetch: 1 };\nexport const { fetch: f } = o;\n"],
    ["a local named self", "export class A { go() { const self = this; return [self]; } }\n"],
    ["a parameter named window", "export const f = (window: { start: number }) => window.start;\n"],
    ["a literal member of a global object, and typeof", "export const c = globalThis.crypto;\nexport const t = typeof globalThis;\nexport const u = typeof fetch;\n"],
    ["fetch in a type position", "export type F = typeof fetch;\nexport const f = (g: typeof globalThis.fetch) => g;\n"],
  ])("passes %s", async (_name, text) => {
    const files: Record<string, string> = text.includes('"./x.js"') ? { "src/x.ts": "export const fetch = () => 1;\n" } : {};
    const { checkGraph } = await load();
    const root = tree({ "src/entry.ts": 'import "./a.js";\n', "src/a.ts": text, ...files });
    expect(checkGraph(["src/entry.ts"], { root }).findings).toEqual([]);
  });

  it("passes each listed transport default and lists exactly fetchImpl and googleFetch", async () => {
    const { TRANSPORT_DEFAULT_NAMES } = await import(new URL("../../scripts/check-hosted-imports.mjs", import.meta.url).href) as { TRANSPORT_DEFAULT_NAMES: readonly string[] };
    expect([...TRANSPORT_DEFAULT_NAMES]).toEqual(["fetchImpl", "googleFetch"]);
    expect(Object.isFrozen(TRANSPORT_DEFAULT_NAMES)).toBe(true);
    const findings = await findingsOf([
      "declare const googleFetch: typeof fetch | undefined;",
      "export const a = (googleFetch ?? fetch)('u');",
      "export const b = (o: { fetchImpl?: typeof fetch }) => (o.fetchImpl ?? fetch)('u');",
      "export const c = (o: { fetchImpl?: typeof fetch }) => o?.fetchImpl ?? (fetch);",
      "export function d(fetchImpl: typeof fetch = fetch) { return fetchImpl; }",
      "export class E { constructor(private readonly fetchImpl: typeof fetch = fetch) {} }",
    ].join("\n"), ["src/a.ts#a", "src/a.ts#b", "src/a.ts#c", "src/a.ts#d", "src/a.ts#E.constructor"]);
    expect(findings).toEqual([]);
  });

  it("checks the import target: a module that passes on the global fetch is flagged where it reads it", async () => {
    const { checkGraph } = await load();
    const root = tree({
      "src/entry.ts": 'import { fetch } from "./x.js";\nexport const r = fetch;\n',
      "src/x.ts": "const f = fetch;\nexport { f as fetch };\n",
    });
    const findings = checkGraph(["src/entry.ts"], { root }).findings;
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(["src/x.ts:1"]);
  });

  it("the repo hosted graph is clean under the checker rule", async () => {
    const { checkGraph } = await load();
    const repo = fileURLToPath(new URL("../..", import.meta.url));
    const { files, findings } = checkGraph(["src/hosted-entry.ts"], { root: repo });
    expect(findings.filter((f) => /fetch|globalThis|global object/.test(f.message))).toEqual([]);
    expect(files).toContain("src/tenant-context.ts");
  });
});

describe("check-hosted-imports: reviewed transport defaults and the origin of a global object name (review round 2, finding 9)", () => {
  const findingsOf = async (text: string, transportDefaults?: readonly string[]) => {
    const { checkGraph } = await load();
    const root = tree({ "src/entry.ts": 'import "./a.js";\n', "src/a.ts": text });
    return checkGraph(["src/entry.ts"], { root, ...(transportDefaults ? { transportDefaults } : {}) }).findings;
  };
  const unreviewed = (findings: Finding[]) => findings.filter((f) => f.message.includes("an unreviewed transport default")).map((f) => f.line);

  it.each([
    ["a parameter default in another function", "export function other(fetchImpl: typeof fetch = fetch) { return fetchImpl; }\n"],
    ["a ?? default in another class method", "export class X {\n  constructor(private readonly o: { fetchImpl?: typeof fetch }) {}\n  m(u: string) { return (this.o.fetchImpl ?? fetch)(u); }\n}\n"],
    ["a default in an anonymous callback", "declare function use(f: () => unknown): void;\ndeclare const googleFetch: typeof fetch | undefined;\nuse(() => googleFetch ?? fetch);\n"],
    ["a default in a callback inside a reviewed method", "export class Api {\n  constructor(private readonly o: { fetchImpl?: typeof fetch }) {}\n  get() { return [1].map(() => this.o.fetchImpl ?? fetch); }\n}\n"],
  ])("rejects an unrelated transport default: %s", async (_name, text) => {
    const findings = await findingsOf(text, ["src/a.ts#Api.get"]);
    expect(unreviewed(findings).length).toBeGreaterThan(0);
  });

  it("accepts the same forms inside the reviewed declarations, and only those", async () => {
    const text = [
      "export function other(fetchImpl: typeof fetch = fetch) { return fetchImpl; }",
      "export class X {",
      "  constructor(private readonly o: { fetchImpl?: typeof fetch }) {}",
      "  m(u: string) { const f = this.o.fetchImpl ?? fetch; return f(u); }",
      "}",
      "declare const googleFetch: typeof fetch | undefined;",
      "export const checks = { count: async () => (googleFetch ?? fetch)('u') };",
    ].join("\n");
    expect(await findingsOf(text, ["src/a.ts#other", "src/a.ts#X.m", "src/a.ts#checks.count"])).toEqual([]);
    // The same text with one entry less: that default is a finding, the others are not.
    expect(unreviewed(await findingsOf(text, ["src/a.ts#other", "src/a.ts#checks.count"]))).toEqual([4]);
  });

  it("a reviewed entry for a file of the graph that holds no default is a stale finding", async () => {
    const findings = await findingsOf("export const n = 1;\n", ["src/a.ts#gone"]);
    expect(findings.map((f) => f.message)).toEqual(["stale transport default: src/a.ts#gone holds no transport default in the hosted graph"]);
    // An entry for a file outside the graph says nothing about this graph.
    expect(await findingsOf("export const n = 1;\n", ["src/other.ts#gone"])).toEqual([]);
  });

  it("accepts a member fetch of a local object named self", async () => {
    expect(await findingsOf("const self = { fetch: (u: string) => u };\nexport const r = self.fetch(\"x\");\nexport const s = self[\"fetch\"];\n")).toEqual([]);
    expect(await findingsOf("export const f = (window: { fetch: (u: string) => string }) => window.fetch(\"x\");\n")).toEqual([]);
  });

  it.each([
    ["a local self whose value is globalThis", "const self = globalThis;\nexport const f = self.fetch;\n"],
    ["an ambient self (declare emits nothing, so it is the global one)", "declare const self: { fetch: typeof fetch };\nexport const f = self.fetch;\n"],
    ["the global self", "export const f = self.fetch;\n"],
  ])("still rejects %s", async (_name, text) => {
    const findings = await findingsOf(text);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.file === "src/a.ts" && f.line > 0)).toBe(true);
  });

  it("the repo hosted graph is clean with the real list, and every entry names a reviewed declaration of that graph", async () => {
    const mod = await import(new URL("../../scripts/check-hosted-imports.mjs", import.meta.url).href) as {
      checkGraph(entries: string[], o: { root: string }): { files: string[]; findings: Finding[] }; TRANSPORT_DEFAULT_DECLARATIONS: readonly string[];
    };
    expect(Object.isFrozen(mod.TRANSPORT_DEFAULT_DECLARATIONS)).toBe(true);
    const repo = fileURLToPath(new URL("../..", import.meta.url));
    const { files, findings } = mod.checkGraph(["src/hosted-entry.ts"], { root: repo });
    expect(findings).toEqual([]);
    for (const entry of mod.TRANSPORT_DEFAULT_DECLARATIONS) expect(files, entry).toContain(entry.split("#")[0]);
  });
});
