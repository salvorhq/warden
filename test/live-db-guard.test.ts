import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, openDiagnosticDb } from "../src/db.js";
import { LIVE_DB_OVERRIDE, linkedWorktree, liveDbRefusal } from "../src/live-db-guard.js";

// A fake home that mimics ~/.config/warden/warden.db. No test touches the real one.
let home: string;
let live: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "warden-guard-home-"));
  mkdirSync(join(home, ".config", "warden"), { recursive: true });
  live = join(home, ".config", "warden", "warden.db");
  writeFileSync(live, "fictional live db");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const liveInstallCode = () => join(home, "dev", "warden-live", "dist", "cli.js");

describe("live database guard", () => {
  it("refuses the live database under a test runner", () => {
    for (const env of [{ VITEST: "true" }, { NODE_ENV: "test" }]) {
      expect(liveDbRefusal(live, { env, realHome: home, codePath: liveInstallCode() })).toBe("a test run");
    }
  });

  it("refuses the live database from code in ~/dev/wt/ and /tmp/", () => {
    for (const codePath of [join(home, "dev", "wt", "warden-x", "dist", "cli.js"), "/tmp/warden/dist/cli.js", "/private/tmp/warden/src/cli.ts"]) {
      expect(liveDbRefusal(live, { env: {}, realHome: home, codePath })).toMatch(/^code in /);
    }
  });

  it("catches WARDEN_HOME at the live folder, a relative path and a symlink", () => {
    const link = join(home, "link-home");
    symlinkSync(join(home, ".config", "warden"), link);
    const guard = { env: { VITEST: "true" }, realHome: home };
    expect(liveDbRefusal(join(link, "warden.db"), guard)).not.toBeNull();
    expect(liveDbRefusal(join(home, ".config", "warden", "..", "warden", "warden.db"), guard)).not.toBeNull();
  });

  it("allows the live database with the override", () => {
    const env = { VITEST: "true", [LIVE_DB_OVERRIDE]: "1" };
    expect(liveDbRefusal(live, { env, realHome: home, codePath: "/tmp/warden/dist/cli.js" })).toBeNull();
  });

  it("allows the live install outside a test run", () => {
    expect(liveDbRefusal(live, { env: {}, realHome: home, codePath: liveInstallCode() })).toBeNull();
  });

  it("does not affect temp databases", () => {
    const guard = { env: { VITEST: "true" }, realHome: home, codePath: "/tmp/warden/dist/cli.js" };
    expect(liveDbRefusal(join(home, "other", "warden.db"), guard)).toBeNull();
    expect(liveDbRefusal(":memory:", guard)).toBeNull();
    const db = openDb(join(home, "temp-warden.db"), guard);
    db.close();
  });

  // a linked git worktree (a .git file) anywhere is scratch code, not only under ~/dev/wt/.
  const checkout = (root: string, linked: boolean) => {
    mkdirSync(join(root, "dist"), { recursive: true });
    if (linked) writeFileSync(join(root, ".git"), "gitdir: /fictional/repo/.git/worktrees/x\n");
    else mkdirSync(join(root, ".git"));
    return join(root, "dist", "cli.js");
  };

  it("refuses the live database from code in a linked git worktree", () => {
    const codePath = checkout(join(home, "src", "warden-feature"), true);
    expect(liveDbRefusal(live, { env: {}, realHome: home, codePath })).toBe(`code in the linked git worktree ${realpathSync(join(home, "src", "warden-feature"))}`);
    expect(liveDbRefusal(live, { env: { [LIVE_DB_OVERRIDE]: "1" }, realHome: home, codePath })).toBeNull();
  });

  it("allows a normal checkout (a .git folder), also inside a linked worktree's parent", () => {
    expect(liveDbRefusal(live, { env: {}, realHome: home, codePath: checkout(join(home, "dev", "warden-live"), false) })).toBeNull();
    // The nearest .git wins: a normal checkout nested in a folder whose parent is a linked worktree.
    checkout(join(home, "outer"), true);
    expect(liveDbRefusal(live, { env: {}, realHome: home, codePath: checkout(join(home, "outer", "inner"), false) })).toBeNull();
    // No .git at all: not a worktree.
    expect(linkedWorktree(join(home, "plain", "dist", "cli.js"))).toBeNull();
  });

  it("finds the worktree from a nested path and from a file that does not exist yet", () => {
    const root = join(home, "wt2", "warden-x");
    checkout(root, true);
    mkdirSync(join(root, "dist", "memory", "deep"), { recursive: true });
    expect(linkedWorktree(join(root, "dist", "memory", "deep", "hmac-key.js"))).toBe(realpathSync(root));
    expect(linkedWorktree(join(root, "not", "built", "yet.js"))).toBe(realpathSync(root));
  });

  it("resolves symlinks: a link into a worktree is refused, a link from a worktree to a checkout is not", () => {
    const wt = join(home, "wt3", "warden-y");
    checkout(wt, true);
    const linkToWt = join(home, "looks-normal");
    symlinkSync(wt, linkToWt);
    expect(liveDbRefusal(live, { env: {}, realHome: home, codePath: join(linkToWt, "dist", "cli.js") })).toMatch(/linked git worktree/);
    const normal = join(home, "normal-repo");
    checkout(normal, false);
    const linkToNormal = join(wt, "link-to-normal");
    symlinkSync(normal, linkToNormal);
    expect(liveDbRefusal(live, { env: {}, realHome: home, codePath: join(linkToNormal, "dist", "cli.js") })).toBeNull();
  });

  it("refuses a diagnostic read of the live database", async () => {
    await expect(openDiagnosticDb(live, { env: { VITEST: "true" }, realHome: home })).rejects.toThrow(/WARDEN_ALLOW_LIVE_DB=1/);
  });

  it("openDb refuses before it touches the file and names the override", () => {
    expect(() => openDb(live, { env: { VITEST: "true" }, realHome: home })).toThrow(/WARDEN_ALLOW_LIVE_DB=1/);
    expect(readFileSync(live, "utf8")).toBe("fictional live db");
  });
});

describe("every SQLite open goes through the guard", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (["node_modules", "results", "fixtures"].includes(e.name) ? [] : files(join(dir, e.name)))
        : /\.(?:ts|mts|js|mjs|cjs)$/.test(e.name) ? [join(dir, e.name)] : []);

  it("only src/db.ts opens better-sqlite3 in src/, scripts/ and eval/; the scripts use openDb", () => {
    const code = ["src", "scripts", "eval"].flatMap(files);
    expect(code.length).toBeGreaterThan(20);
    const offenders = code.filter((f) => f !== join("src", "db.ts")).filter((f) => {
      const text = readFileSync(join(root, f), "utf8");
      // "import type" is fine: it opens nothing. A value import, require() or node:sqlite could open a file.
      return /import\s+(?!type\b)[^;]*from\s+["'](?:better-sqlite3|node:sqlite)["']|require\(\s*["'](?:better-sqlite3|node:sqlite)["']\s*\)|import\(\s*["'](?:better-sqlite3|node:sqlite)["']/.test(text)
        || /\bnew\s+Database\s*\(/.test(text);
    });
    expect(offenders).toEqual([]);
    expect(readFileSync(join(root, "src", "db.ts"), "utf8")).toMatch(/assertLiveDbAllowed\(path, guard\);\n[\s\S]*new Database\(path\)/);
  });

  it("src/ has exactly one new Database(, inside openDb in src/db.ts", () => {
    const hits = files("src").flatMap((f) => {
      const text = readFileSync(join(root, f), "utf8");
      return [...text.matchAll(/\bnew\s+Database\s*\(/g)].map((m) => ({ f, at: m.index! }));
    });
    expect(hits.map((h) => h.f)).toEqual([join("src", "db.ts")]);
    const db = readFileSync(join(root, "src", "db.ts"), "utf8");
    const start = db.indexOf("export function openDb(");
    const end = db.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(-1);
    expect(hits[0]!.at).toBeGreaterThan(start);
    expect(hits[0]!.at).toBeLessThan(end);
  });

  it("a raw new Database() in a test refuses a file in the live home", () => {
    // test/setup.ts wraps better-sqlite3 with the guard. The probe file does not exist, and readonly with
    // fileMustExist never creates it, so even a broken wrapper cannot touch the live home.
    const probe = join(userInfo().homedir, ".config", "warden", "no-such-guard-probe.db");
    expect(() => new Database(probe, { readonly: true, fileMustExist: true })).toThrow(/Refusing to open the live Warden database/);
    const temp = new Database(join(home, "fixture.db"));
    temp.close();
  });

  it("refuses the memory HMAC key and any other file in the live home", () => {
    const guard = { env: { VITEST: "true" }, realHome: home };
    for (const name of ["memory-hmac.key", "config.yaml", "warden.db-wal"]) {
      expect(liveDbRefusal(join(home, ".config", "warden", name), guard)).toBe("a test run");
    }
    expect(liveDbRefusal(join(home, ".config", "warden-other", "memory-hmac.key"), guard)).toBeNull();
  });
});
