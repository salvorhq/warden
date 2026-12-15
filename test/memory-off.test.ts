import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { buildInstructions } from "../src/mcp/instructions.js";

// GAIA memory is not part of the first public release. It stays off unless config.yaml sets memory.enabled: true.

describe("GAIA memory off by default", () => {
  it("parses memory.enabled as false when config.yaml does not set it", () => {
    expect(parseConfig('bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\n').memory.enabled).toBe(false);
    expect(parseConfig('bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\nmemory:\n  enabled: true\n').memory.enabled).toBe(true);
  });

  it("leaves memory_recall out of the server instructions", () => {
    expect(buildInstructions(["vault"])).not.toContain("memory_recall");
  });

  it("refuses the capture commands", async () => {
    const err: string[] = [];
    const io = { out: () => {}, err: (s: string) => err.push(s) };
    expect(await runCli(["init", "--name", "Alex", "--no-tailscale"], io)).toBe(0);
    for (const sub of ["scan", "install", "watch"]) {
      err.length = 0;
      expect(await runCli(["memory", sub], io)).not.toBe(0);
      expect(err.join("\n")).toContain("GAIA memory is not part of this release");
    }
  });
});
