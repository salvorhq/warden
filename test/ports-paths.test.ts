import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initHome } from "../src/cli.js";
import { dbPath, googleHome, granolaHome, loadConfig, notionHome, readerPath, wardenHome, whatsappSocketPath } from "../src/config.js";
import { WORKER_PATH } from "../src/extract/run.js";
import { MEMORY_HMAC_KEY_FILE } from "../src/memory/hmac-key.js";
import { MACHINE_ID_FILE } from "../src/memory/machine.js";
import { openContext } from "../src/ports/context.js";
import { localPaths, packagePaths } from "../src/ports/paths.js";
import { tokenPath } from "../src/token-files.js";
import { webSessionPaths, webTokenPath } from "../src/web/auth.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "warden-paths-")); dirs.push(dir); return dir; };
const saved = process.env.WARDEN_HOME;
afterEach(() => {
  process.env.WARDEN_HOME = saved;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Paths port, version 1", () => {
  it("names the same files as the path functions on main", () => {
    const home = temp();
    process.env.WARDEN_HOME = home;
    const paths = localPaths();
    expect(paths.home).toBe(wardenHome());
    expect(paths.configFile).toBe(join(home, "config.yaml"));
    expect(paths.envFile).toBe(join(home, ".env"));
    expect(paths.db).toBe(join(home, "warden.db"));
    expect(paths.tokenFile("claude")).toBe(tokenPath("claude"));
    expect(paths.legacyTokenFile("claude")).toBe(join(home, "claude-token"));
    expect(paths.googleDir).toBe(googleHome());
    expect(paths.upstreamDir("notion")).toBe(notionHome());
    expect(paths.upstreamDir("granola")).toBe(granolaHome());
    expect(paths.web.token).toBe(webTokenPath());
    expect({ key: paths.web.sessionKey, sessions: paths.web.sessions }).toEqual(webSessionPaths());
    expect(paths.memory).toEqual({ hmacKey: join(home, MEMORY_HMAC_KEY_FILE), machineId: join(home, MACHINE_ID_FILE) });
    expect(paths.readerBinary).toBe(readerPath());
    expect(paths.readerSocket).toBe(join(home, "run", "whatsapp.sock"));
    expect(paths.logFile("dev.warden.server")).toBe(join(home, "logs", "dev.warden.server.log"));
    expect(paths.temp).toBe(join(home, "tmp"));
  });

  it("uses ~/.config/warden when WARDEN_HOME is unset or empty, and makes a relative value absolute", () => {
    expect(localPaths({ env: {}, userHome: "/Users/example" }).home).toBe("/Users/example/.config/warden");
    expect(localPaths({ env: { WARDEN_HOME: "" }, userHome: "/Users/example" }).home).toBe("/Users/example/.config/warden");
    expect(localPaths({ env: { WARDEN_HOME: "relative/home" } }).home).toBe(resolve("relative/home"));
  });

  it("takes the database and the socket path from the config when the edge passes them", () => {
    const paths = localPaths({ env: { WARDEN_HOME: "/tmp/example-home" }, db: "/tmp/other/warden.db", readerSocket: "/tmp/other/reader.sock" });
    expect(paths.db).toBe("/tmp/other/warden.db");
    expect(paths.readerSocket).toBe("/tmp/other/reader.sock");
  });

  it("refuses an agent id that could leave the tokens folder", () => {
    const paths = localPaths({ env: { WARDEN_HOME: "/tmp/example-home" } });
    expect(() => paths.tokenFile("../x")).toThrow("Invalid agent ID.");
    expect(() => paths.legacyTokenFile("a/b")).toThrow("Invalid agent ID.");
  });

  it("finds the package files in a checkout", () => {
    const pkg = packagePaths();
    expect(pkg.kind).toBe("checkout");
    expect(existsSync(join(pkg.root, "package.json"))).toBe(true);
    expect(existsSync(join(pkg.webAssetsDir, "app.css"))).toBe(true);
    expect(existsSync(join(pkg.launchdTemplatesDir, "dev.warden.memory.plist"))).toBe(true);
    expect(existsSync(join(pkg.readerSourceDir, "Cargo.toml"))).toBe(true);
    expect(existsSync(join(pkg.scriptsDir, "setup.mjs"))).toBe(true);
    expect(pkg.extractWorker).toBe(WORKER_PATH);
    expect(pkg.cliEntry).toBe(join(pkg.root, "dist", "cli.js"));
    expect(localPaths({ env: { WARDEN_HOME: "/tmp/example-home" } }).readerBuildDir).toBe(join(pkg.root, "reader", "target"));
  });

  it("builds the reader under WARDEN_HOME for an npm package install (no src/ folder)", () => {
    const root = temp();
    const paths = localPaths({ env: { WARDEN_HOME: "/tmp/example-home" }, packageRoot: root });
    expect(paths.pkg.kind).toBe("package");
    expect(paths.readerBuildDir).toBe("/tmp/example-home/build/reader-target");
    expect(paths.pkg.cliEntry).toBe(join(root, "dist", "cli.js"));
  });
});

describe("openContext, version 2", () => {
  it("opens the local Warden the way the CLI does and closes it", async () => {
    const home = temp();
    process.env.WARDEN_HOME = home;
    initHome({ name: "Alex", noTailscale: true }, { out: () => {}, err: () => {} });
    const context = await openContext();
    try {
      expect(context.paths.home).toBe(home);
      expect(context.paths.db).toBe(dbPath(loadConfig()));
      expect(context.paths.readerSocket).toBe(whatsappSocketPath(loadConfig()));
      expect(await context.admin.agents.list()).toEqual([]);
      expect((await context.admin.audit.verify()).ok).toBe(true);
      expect(await context.admin.connections.enabled()).toContain("vault");
      expect(context.admin.webToken.path).toBe(join(home, "web-token"));
      expect(Object.keys(context.admin).sort()).toEqual(["agents", "approvals", "audit", "connections", "rules", "trust", "vault", "webToken"]);
    } finally {
      context.close();
      context.close();
    }
  });
});
