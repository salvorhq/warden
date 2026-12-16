import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeHome } from "../src/setup/home.js";
import { judgeHome, resolveHomeInput, shellExportLine, type HomeFacts } from "../src/setup/plan.js";

describe("resolveHomeInput", () => {
  const ctx = { cwd: "/work/dir", userHome: "/Users/ann", fallback: "/Users/ann/.config/warden" };
  it("keeps the default for an empty answer", () => {
    expect(resolveHomeInput("", ctx)).toBe("/Users/ann/.config/warden");
    expect(resolveHomeInput("   ", ctx)).toBe("/Users/ann/.config/warden");
  });
  it("expands ~ and ~/", () => {
    expect(resolveHomeInput("~", ctx)).toBe("/Users/ann");
    expect(resolveHomeInput("~/warden-data", ctx)).toBe("/Users/ann/warden-data");
  });
  it("resolves a relative path against the current folder and drops a trailing slash", () => {
    expect(resolveHomeInput("data/warden/", ctx)).toBe("/work/dir/data/warden");
    expect(resolveHomeInput("../other", ctx)).toBe("/work/other");
  });
  it("keeps an absolute path", () => {
    expect(resolveHomeInput(" /srv/warden ", ctx)).toBe("/srv/warden");
  });
  it("does not expand ~user", () => {
    expect(resolveHomeInput("~bob/x", ctx)).toBe("/work/dir/~bob/x");
  });
});

describe("judgeHome", () => {
  const dir = (more: Partial<HomeFacts> = {}): HomeFacts => ({ path: "/d", kind: "dir", entries: [], hasConfig: false, writable: true, ...more });
  it("refuses a file", () => {
    expect(judgeHome({ path: "/f", kind: "file", entries: [], hasConfig: false, writable: false })).toEqual({ kind: "error", message: "/f is a file, not a folder." });
  });
  it("reuses a folder with config.yaml, also when it holds other files", () => {
    expect(judgeHome(dir({ hasConfig: true, entries: ["config.yaml", "warden.db"] }))).toEqual({ kind: "reuse" });
  });
  it("accepts an empty folder and ignores .DS_Store", () => {
    expect(judgeHome(dir())).toEqual({ kind: "new" });
    expect(judgeHome(dir({ entries: [".DS_Store"] }))).toEqual({ kind: "new" });
  });
  it("asks to confirm a non-empty folder without config", () => {
    expect(judgeHome(dir({ entries: ["notes.txt", "x"] }))).toEqual({ kind: "confirm", message: "/d is not empty (2 items) and holds no Warden config." });
  });
  it("refuses a folder that is not writable", () => {
    expect(judgeHome(dir({ writable: false })).kind).toBe("error");
  });
  it("accepts a missing folder under a writable folder", () => {
    expect(judgeHome({ path: "/a/b/c", kind: "missing", entries: [], hasConfig: false, writable: false, ancestor: { path: "/a", kind: "dir", writable: true } }))
      .toEqual({ kind: "new" });
  });
  it("refuses a missing folder under a file or a read-only folder", () => {
    const missing = { path: "/a/b", kind: "missing" as const, entries: [], hasConfig: false, writable: false };
    expect(judgeHome({ ...missing, ancestor: { path: "/a", kind: "file", writable: false } })).toEqual({ kind: "error", message: "Setup cannot create /a/b: /a is a file." });
    expect(judgeHome({ ...missing, ancestor: { path: "/a", kind: "dir", writable: false } })).toEqual({ kind: "error", message: "Setup cannot create /a/b: /a is not writable." });
  });
});

describe("shellExportLine", () => {
  it("quotes the path for a POSIX shell", () => {
    expect(shellExportLine("/Users/ann/warden data")).toBe('export WARDEN_HOME="/Users/ann/warden data"');
    expect(shellExportLine('/x/"$HOME`\\')).toBe('export WARDEN_HOME="/x/\\"\\$HOME\\`\\\\"');
  });
});

describe("probeHome", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "warden-probe-")); });
  afterEach(() => { chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); });

  it("sees a missing folder, its nearest existing parent and whether it is writable", () => {
    const facts = probeHome(join(root, "a", "b"));
    expect(facts).toMatchObject({ kind: "missing", ancestor: { path: root, kind: "dir", writable: true } });
    expect(judgeHome(facts)).toEqual({ kind: "new" });
  });
  it("sees a file and a file in the path", () => {
    writeFileSync(join(root, "f"), "x");
    expect(probeHome(join(root, "f")).kind).toBe("file");
    expect(judgeHome(probeHome(join(root, "f", "sub"))).kind).toBe("error");
  });
  it("sees the entries and a config.yaml", () => {
    writeFileSync(join(root, "notes.txt"), "x");
    expect(judgeHome(probeHome(root)).kind).toBe("confirm");
    writeFileSync(join(root, "config.yaml"), "subject: { name: A }\n");
    expect(judgeHome(probeHome(root))).toEqual({ kind: "reuse" });
  });
  it("sees a parent that is not writable", () => {
    chmodSync(root, 0o500);
    expect(judgeHome(probeHome(join(root, "new")))).toMatchObject({ kind: "error" });
  });
});
