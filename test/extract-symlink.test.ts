import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Phase 0 diagnosis of the 12 failing text-extraction tests (16 Dec 2026).
 *
 * Cause: the worktree had a node_modules folder that was a symbolic link to the node_modules of another checkout.
 * src/extract/run.ts gives the worker read access to the REAL folders of fflate and pdfjs-dist (packageRoot calls
 * realpathSync). Node resolves the import through <worktree>/node_modules/fflate/package.json, the link-side path.
 * Node's permission model checks the path as written, so the read gets ERR_ACCESS_DENIED. Under sandbox-exec the
 * link is not readable either, and the same import ends as ERR_MODULE_NOT_FOUND. The extractor then returns "failed".
 * This is fail-closed and it is a layout limit, not a sandbox defect: the allow list is not wider than it must be.
 *
 * These tests state the limit with a small stand-in package. They do not need the repo to be in the failing layout.
 * If Node changes this rule, the first test fails. Then read the report again before any change to run.ts.
 */
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "warden-symlink-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A real node_modules folder with one package, and an app folder with a worker that imports it. */
function layout(name: string, link: boolean): { worker: string; realDep: string } {
  const store = join(scratch, name, "store", "node_modules");
  const dep = join(store, "dep");
  mkdirSync(dep, { recursive: true });
  writeFileSync(join(dep, "package.json"), JSON.stringify({ name: "dep", type: "module", exports: "./index.js" }));
  writeFileSync(join(dep, "index.js"), "export const word = 'fictional';\n");
  const app = join(scratch, name, "app");
  mkdirSync(join(app, "src"), { recursive: true });
  writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(app, "src", "worker.mjs"), "import { word } from 'dep';\nprocess.stdout.write(word);\n");
  if (link) symlinkSync(store, join(app, "node_modules"));
  else cpSync(store, join(app, "node_modules"), { recursive: true });
  return { worker: join(app, "src", "worker.mjs"), realDep: realpathSync(join(app, "node_modules", "dep")) };
}

/** The same read flags as workerArgs in src/extract/run.ts: the worker folder and the real library folder. */
function run(worker: string, realDep: string) {
  return spawnSync(process.execPath, ["--permission", `--allow-fs-read=${join(worker, "..")}${sep}`, `--allow-fs-read=${realDep}${sep}`, worker], { env: {}, encoding: "utf8" });
}

describe("known limit: the extract worker needs a real node_modules folder", () => {
  it("a worker cannot import a library through a symlinked node_modules folder", () => {
    const { worker, realDep } = layout("linked", true);
    const result = run(worker, realDep);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("ERR_ACCESS_DENIED");
    expect(result.stderr).toContain(join(scratch, "linked", "app", "node_modules", "dep", "package.json"));
  });

  it("the same worker imports the library from a real node_modules folder", () => {
    const { worker, realDep } = layout("real", false);
    const result = run(worker, realDep);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("fictional");
  });
});
