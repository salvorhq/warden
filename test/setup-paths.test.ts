import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dbPath, granolaHome, notionHome, parseConfig, readerPath, wardenHome, whatsappSocketPath } from "../src/config.js";
import { memoryHmacKeyPath } from "../src/memory/hmac-key.js";
import { paths } from "../src/setup/paths.js";
import { tokenPath } from "../src/token-files.js";
import { webTokenPath } from "../src/web/auth.js";

// The installer adapter on top of the Paths port must name the same files as the path functions of today.
describe("setup paths", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "warden-paths-")); process.env.WARDEN_HOME = home; });
  afterEach(() => { delete process.env.WARDEN_HOME; rmSync(home, { recursive: true, force: true }); });

  it("matches config.ts, token-files.ts, web/auth.ts and memory/hmac-key.ts", () => {
    const config = parseConfig("bind: [\"127.0.0.1\"]\nsubject: { name: Ann }\n");
    expect(paths.home()).toBe(wardenHome());
    expect(paths.config()).toBe(join(wardenHome(), "config.yaml"));
    expect(paths.db(config)).toBe(dbPath(config));
    expect(paths.defaultDb()).toBe(dbPath(config));
    expect(paths.reader()).toBe(readerPath());
    expect(paths.whatsappSocket(config)).toBe(whatsappSocketPath(config));
    expect(paths.agentToken("claude-code")).toBe(tokenPath("claude-code"));
    expect(() => paths.agentToken("../x")).toThrow("Invalid agent ID.");
    expect(paths.webToken()).toBe(webTokenPath());
    expect(paths.memoryKey()).toBe(memoryHmacKeyPath());
    expect(paths.granolaCredentials()).toBe(join(granolaHome(), "credentials.enc"));
    expect(paths.notionCredentials()).toBe(join(notionHome(), "credentials.enc"));
    expect(paths.funnelFile()).toBe(join(wardenHome(), "funnel.json"));
  });

  it("follows a WARDEN_HOME change and takes a folder argument", () => {
    const other = join(home, "other");
    expect(paths.config(other)).toBe(join(other, "config.yaml"));
    process.env.WARDEN_HOME = other;
    expect(paths.home()).toBe(other);
    expect(paths.agentToken("a")).toBe(join(other, "tokens", "a"));
  });

  it("finds the package files from the repo root", () => {
    const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
    expect(paths.packageRoot()).toBe(root);
    expect(paths.cli()).toBe(join(root, "dist", "cli.js"));
    expect(paths.script("setup.mjs")).toBe(join(root, "scripts", "setup.mjs"));
    expect(paths.webAssets()).toBe(join(root, "web", "assets"));
  });
});
