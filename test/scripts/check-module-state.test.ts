import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/check-module-state.mjs", import.meta.url));
const load = async () => await import(new URL("../../scripts/check-module-state.mjs", import.meta.url).href) as {
  run(argv: string[], o: { root: string; log: (s: string) => void; error: (s: string) => void }): number;
};

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "warden-module-state-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

async function check(files: Record<string, string>): Promise<{ code: number; errors: string[] }> {
  const { run } = await load();
  const errors: string[] = [];
  const code = run(["src/entry.ts"], { root: tree(files), log: () => {}, error: (line) => errors.push(line) });
  return { code, errors: errors.filter((line) => line.startsWith("ERROR")) };
}

describe("check-module-state", () => {
  it("passes read-only tables, frozen values, functions and classes with instance state", async () => {
    const result = await check({
      "src/entry.ts": [
        'export * from "./lib.js";',
        "const TABLE = { a: 1, b: 2 };",
        "const NAMES = new Set([\"a\"]);",
        "export const FROZEN = Object.freeze([1, 2]);",
        "const PATTERN = /a+/i;",
        "const schema = makeSchema();",
        "function makeSchema() { return { kind: 1 }; }",
        "export class Store { private rows = new Map<string, number>(); static readonly LIMIT = 3; add(k: string) { this.rows.set(k, 1); } }",
        "export function local() { const rows: number[] = []; rows.push(1); const TABLE = { a: 2 }; TABLE.a = 3; return [rows, TABLE, NAMES.has(\"a\"), schema]; }",
        "export const read = (key: keyof typeof TABLE) => TABLE[key];",
      ].join("\n"),
      "src/lib.ts": "export const LIST = [1, 2];\nexport const first = () => LIST[0];\n",
    });
    expect(result).toEqual({ code: 0, errors: [] });
  });

  it("refuses let, var, instances, IIFEs, shared regexes, static state and load-time code", async () => {
    const result = await check({
      "src/entry.ts": [
        "let count = 0;",
        "var legacy = 1;",
        "class Cache {}",
        "const cache = new Cache();",
        "const counter = (() => { let n = 0; return () => n++; })();",
        "const GLOBAL = /a/g;",
        "export class Holder { static items: string[] = []; static { void 0; } }",
        'console.log("loaded");',
        "export { count, legacy, cache, counter, GLOBAL };",
      ].join("\n"),
    });
    expect(result.code).toBe(1);
    expect(result.errors.map((line) => line.replace(/^ERROR src\/entry\.ts:\d+: /, ""))).toEqual([
      'module-level "let count" is mutable state',
      'module-level "var legacy" is mutable state',
      'module-level const "cache" holds a class instance (new Cache(...))',
      'module-level const "counter" holds the result of an immediately called function, which can close over state',
      'module-level const "GLOBAL" holds a regular expression with the g or y flag (lastIndex is shared state)',
      'class "Holder" has a static property "items" that is not readonly',
      'class "Holder" has a static block, which runs once for the isolate',
      "a top-level expression statement runs at load time and can write shared state",
    ]);
  });

  it("refuses a container that code writes to, in the module and through an import", async () => {
    const result = await check({
      "src/entry.ts": [
        'import { SHARED } from "./shared.js";',
        'import * as ns from "./ns.js";',
        "const seen = new Map<string, number>();",
        "const list: number[] = [];",
        "const byKey: Record<string, number[]> = {};",
        "export function note(k: string) { seen.set(k, 1); list.push(1); (byKey[k] ??= []).push(1); SHARED.count++; ns.ITEMS.push(1); }",
      ].join("\n"),
      "src/shared.ts": "export const SHARED = { count: 0 };\n",
      "src/ns.ts": "export const ITEMS: number[] = [];\n",
    });
    expect(result.code).toBe(1);
    expect(result.errors.map((line) => line.replace(/, and .*$/, ""))).toEqual([
      'ERROR src/entry.ts:3: module-level const "seen" holds new Map(...)',
      'ERROR src/entry.ts:4: module-level const "list" holds an array literal',
      'ERROR src/entry.ts:5: module-level const "byKey" holds an object literal',
      'ERROR src/ns.ts:1: module-level const "ITEMS" holds an array literal',
      'ERROR src/shared.ts:1: module-level const "SHARED" holds an object literal',
    ]);
  });

  it("refuses a write to globalThis anywhere", async () => {
    const result = await check({ "src/entry.ts": "export function f() { (globalThis as Record<string, unknown>).x = 1; Object.assign(globalThis, { y: 2 }); }\n" });
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("writes to globalThis");
  });

  it("accepts an allow comment with a reason, on the line or the line before", async () => {
    const result = await check({
      "src/entry.ts": [
        "// module-state-ok: fictional reason",
        "let count = 0;",
        "const seen = new WeakMap<object, number>(); // module-state-ok: keyed by an object of one context",
        "export function f(key: object) { count++; seen.set(key, count); }",
      ].join("\n"),
    });
    expect(result).toEqual({ code: 0, errors: [] });
  });

  it("does not count a local of the same name as a write", async () => {
    const result = await check({
      "src/entry.ts": "const rows: number[] = [];\nexport function f(rows: number[]) { rows.push(1); }\nexport function g() { const rows = [1]; rows.pop(); return rows; }\nexport const n = rows.length;\n",
    });
    expect(result).toEqual({ code: 0, errors: [] });
  });

  it("passes on the repo hosted entry", () => {
    const ok = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/^check-module-state: OK, \d+ module/);
  });
});

describe("check-module-state: default exports, static containers, frozen literals and barrels", () => {
  it("flags export default of a container that a module writes through the default import", async () => {
    const result = await check({
      "src/entry.ts": 'import cache from "./cache.js";\nexport const put = (k: string) => cache.set(k, 1);\n',
      "src/cache.ts": "export default new Map<string, number>();\n",
    });
    expect(result.code).toBe(1);
    expect(result.errors).toEqual([expect.stringMatching(/^ERROR src\/cache\.ts:1: module-level const "default" holds new Map\(\.\.\.\), and src\/entry\.ts:2 writes to it/)]);
  });

  it("flags export default of a class instance, and follows export default of a named container", async () => {
    const instance = await check({ "src/entry.ts": "class Box {}\nexport default new Box();\n" });
    expect(instance.errors).toEqual([expect.stringContaining("the default export holds a class instance (new Box(...))")]);
    const named = await check({
      "src/entry.ts": 'import list from "./list.js";\nexport const add = () => list.push(1);\n',
      "src/list.ts": "const list: number[] = [];\nexport default list;\n",
    });
    expect(named.errors).toEqual([expect.stringContaining('module-level const "list" holds an array literal, and src/entry.ts:2 writes to it')]);
  });

  it("passes an export default container that nothing writes", async () => {
    const result = await check({ "src/entry.ts": 'import table from "./table.js";\nexport const get = () => table.a;\n', "src/table.ts": "export default { a: 1 };\n" });
    expect(result).toEqual({ code: 0, errors: [] });
  });

  it("flags a static readonly container when code writes to it, here or in another module", async () => {
    const here = await check({ "src/entry.ts": "export class H { static readonly cache = new Map<string, number>(); }\nexport const put = () => H.cache.set(\"a\", 1);\n" });
    expect(here.errors).toEqual([expect.stringContaining('module-level const "H.cache" holds new Map(...), and src/entry.ts:2 writes to it')]);
    const there = await check({
      "src/entry.ts": 'import { H } from "./h.js";\nexport const put = () => { H.list.push(1); };\n',
      "src/h.ts": "export class H { static readonly list: number[] = []; }\n",
    });
    expect(there.errors).toEqual([expect.stringContaining('"H.list" holds an array literal, and src/entry.ts:2 writes to it')]);
  });

  it("passes a static readonly container that is only read", async () => {
    const result = await check({ "src/entry.ts": "export class H { static readonly names = new Set([\"a\"]); static has(n: string) { return H.names.has(n); } }\n" });
    expect(result).toEqual({ code: 0, errors: [] });
  });

  it("flags a container inside Object.freeze when code writes to it, also nested and in arrays", async () => {
    const result = await check({
      "src/entry.ts": [
        "const box = Object.freeze({ m: new Map<string, number>(), n: 1 });",
        "const deep = Object.freeze({ inner: Object.freeze({ list: [] as number[] }) });",
        "const rows = Object.freeze([{ hits: 0 }]);",
        "const config = Object.freeze({ table: { a: 1 } });",
        'export const a = () => box.m.set("k", 1);',
        "export const b = () => deep.inner.list.push(1);",
        "export const c = () => { rows[0]!.hits++; };",
        "export const d = () => { config.table.a = 2; };",
      ].join("\n"),
    });
    expect(result.code).toBe(1);
    expect(result.errors.map((line) => line.replace(/^ERROR src\/entry\.ts:\d+: /, "").replace(/, and .*/, ""))).toEqual([
      'module-level const "box.m" holds new Map(...)',
      'module-level const "deep.inner.list" holds an array literal',
      'module-level const "rows.0" holds an object literal',
      'module-level const "config.table" holds an object literal',
    ]);
  });

  it("passes Object.freeze with inner containers that are only read", async () => {
    const result = await check({
      "src/entry.ts": "const box = Object.freeze({ names: new Set([\"a\"]), table: { a: 1 } });\nexport const has = (n: string) => box.names.has(n) && box.table.a === 1;\n",
    });
    expect(result).toEqual({ code: 0, errors: [] });
  });

  it("follows a write through barrels: export { X } from, export { X as Y } from, export * from, and import then export", async () => {
    const result = await check({
      "src/entry.ts": [
        'import { A, Renamed, C, D } from "./barrel.js";',
        'import * as ns from "./barrel.js";',
        "export const run = () => { A.push(1); Renamed.add(1); C.set(1, 1); D.x = 1; ns.E.push(1); };",
      ].join("\n"),
      "src/barrel.ts": 'export { A } from "./a.js";\nexport { B as Renamed } from "./b.js";\nexport * from "./c.js";\nimport { D } from "./d.js";\nexport { D };\nexport * from "./e.js";\n',
      "src/a.ts": "export const A: number[] = [];\n",
      "src/b.ts": "export const B = new Set<number>();\n",
      "src/c.ts": "export const C = new Map<number, number>();\n",
      "src/d.ts": "export const D: Record<string, number> = {};\n",
      "src/e.ts": 'export { E } from "./e2.js";\n',
      "src/e2.ts": "export const E: number[] = [];\n",
    });
    expect(result.code).toBe(1);
    expect(result.errors.map((line) => line.replace(/^ERROR /, "").replace(/:\d+: module-level const /, " ").replace(/ holds .*/, ""))).toEqual([
      'src/a.ts "A"', 'src/b.ts "B"', 'src/c.ts "C"', 'src/d.ts "D"', 'src/e2.ts "E"',
    ]);
  });

  it("does not loop on a barrel cycle", async () => {
    const result = await check({
      "src/entry.ts": 'import { X } from "./a.js";\nexport const run = () => X.push(1);\n',
      "src/a.ts": 'export * from "./b.js";\n',
      "src/b.ts": 'export * from "./a.js";\n',
    });
    expect(result).toEqual({ code: 0, errors: [] });
  });
});

describe("check-module-state: class expressions and shorthand members of Object.freeze", () => {
  it("flags a static readonly container of a class expression that a top-level const holds, when code writes to it", async () => {
    const here = await check({ "src/entry.ts": "export const H = class { static readonly cache = new Map<string, number>(); };\nexport const put = () => H.cache.set(\"a\", 1);\n" });
    expect(here.errors).toEqual([expect.stringContaining('module-level const "H.cache" holds new Map(...), and src/entry.ts:2 writes to it')]);
    const there = await check({
      "src/entry.ts": 'import { H } from "./h.js";\nexport const put = () => { H.list.push(1); };\n',
      "src/h.ts": "export const H = class Named { static readonly list: number[] = []; };\n",
    });
    expect(there.errors).toEqual([expect.stringContaining('"H.list" holds an array literal, and src/entry.ts:2 writes to it')]);
  });

  it("flags a static property that is not readonly and a static block in a class expression", async () => {
    const result = await check({ "src/entry.ts": "export const H = class { static cache = new Map(); };\nexport const K = class { static { } };\n" });
    expect(result.code).toBe(1);
    expect(result.errors.map((line) => line.replace(/^ERROR src\/entry\.ts:\d+: /, ""))).toEqual([
      'class "H" has a static property "cache" that is not readonly',
      'class "K" has a static block, which runs once for the isolate',
    ]);
  });

  it("passes a class expression whose static readonly container is only read", async () => {
    const result = await check({ "src/entry.ts": "export const H = class { static readonly names = new Set([\"a\"]); };\nexport const has = (n: string) => H.names.has(n);\n" });
    expect(result).toEqual({ code: 0, errors: [] });
  });

  it("flags a write through a shorthand or named member of Object.freeze that holds a top-level container", async () => {
    const result = await check({
      "src/entry.ts": [
        "const inner = new Map<string, number>();",
        "const list: number[] = [];",
        "const nested = Object.freeze({ table: { a: 1 } });",
        "const box = Object.freeze({ inner, named: list, nested });",
        'export const a = () => box.inner.set("k", 1);',
        "export const b = () => box.named.push(1);",
        "export const c = () => { box.nested.table.a = 2; };",
      ].join("\n"),
    });
    expect(result.code).toBe(1);
    expect(result.errors.map((line) => line.replace(/^ERROR src\/entry\.ts:\d+: /, "").replace(/, and .*/, ""))).toEqual([
      'module-level const "box.inner" holds new Map(...) (the container "inner")',
      'module-level const "box.named" holds an array literal (the container "list")',
      'module-level const "box.nested.table" holds an object literal (the container "nested.table")',
    ]);
  });

  it("passes a shorthand member of Object.freeze that is only read, or that names a value that is not a container", async () => {
    const result = await check({
      "src/entry.ts": [
        "const inner = new Map<string, number>();",
        "function helper() { return 1; }",
        "const box = Object.freeze({ inner, helper });",
        'export const a = () => box.inner.get("k") ?? box.helper();',
      ].join("\n"),
    });
    expect(result).toEqual({ code: 0, errors: [] });
  });
});
