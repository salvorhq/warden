import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sameNode, stableNodePath } from "../src/node-path.js";

describe("stableNodePath", () => {
  it("uses the opt link for a Cellar path that it points at", () => {
    const brew = mkdtempSync(join(tmpdir(), "warden-brew-"));
    const cellar = join(brew, "Cellar", "node", "26.1.0", "bin");
    mkdirSync(cellar, { recursive: true });
    writeFileSync(join(cellar, "node"), "");
    mkdirSync(join(brew, "opt"), { recursive: true });
    symlinkSync(join(brew, "Cellar", "node", "26.1.0"), join(brew, "opt", "node"));
    expect(stableNodePath(join(cellar, "node"))).toBe(join(brew, "opt", "node", "bin", "node"));
    expect(sameNode(join(cellar, "node"), join(brew, "opt", "node", "bin", "node"))).toBe(true);
  });

  it("keeps other paths", () => {
    expect(stableNodePath("/usr/local/bin/node")).toBe("/usr/local/bin/node");
    expect(stableNodePath("/nowhere/Cellar/node/1.0.0/bin/node")).toBe("/nowhere/Cellar/node/1.0.0/bin/node");
  });
});
