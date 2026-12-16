import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { connectGranola } from "../src/granola/connect.js";
import { GranolaVault } from "../src/granola/credentials.js";
import { startFakeGranola } from "./helpers/fake-granola.js";

let home: string;
let fake: Awaited<ReturnType<typeof startFakeGranola>>;
let out: string[];
let err: string[];
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "warden-connect-"));
  process.env.WARDEN_HOME = home;
  out = []; err = [];
  fake = await startFakeGranola();
});
afterEach(async () => { delete process.env.WARDEN_HOME; rmSync(home, { recursive: true, force: true }); await fake.close(); });

const sign = (url: string) => fake.approve(url);

describe("connectGranola", () => {
  it("runs discovery, registration and PKCE sign-in, then stores encrypted tokens and pins the tools", async () => {
    const vault = new GranolaVault(join(home, "granola"));
    let authUrl = "";
    await connectGranola({ mcpUrl: fake.mcpUrl, vault, out: (l) => out.push(l),
      openUrl: async (url) => { authUrl = url; expect((await sign(url)).status).toBe(200); } });
    const url = new URL(authUrl);
    expect(url.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(fake.registrations).toHaveLength(1);
    const stored = vault.load()!;
    expect(stored.tokens.access_token).toMatch(/^gat-/);
    expect(stored.client.client_id).toBe("client-1");
    expect(stored.fingerprint?.tools).toHaveProperty("search_meetings");
    expect(readFileSync(join(home, "granola", "credentials.enc"), "utf8")).not.toContain(stored.tokens.refresh_token);
  });

  it("rejects a callback with the wrong state and does not store anything", async () => {
    const vault = new GranolaVault(join(home, "granola"));
    await expect(connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, timeoutMs: 400,
      openUrl: async (url) => { expect((await fake.approve(url, (r) => r.searchParams.set("state", "forged"))).status).toBe(400); } })).rejects.toThrow(/No sign-in arrived/);
    expect(vault.load()).toBeNull();
  });

  it("fails when Granola reports an error", async () => {
    const vault = new GranolaVault(join(home, "granola"));
    await expect(connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined,
      openUrl: async (url) => { await fake.approve(url, (r) => { r.searchParams.delete("code"); r.searchParams.set("error", "access_denied"); }); } })).rejects.toThrow(/refused the sign-in/);
    expect(vault.load()).toBeNull();
  });

  it("frees the loopback port when it ends", async () => {
    const vault = new GranolaVault(join(home, "granola"));
    let redirect = "";
    await connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { redirect = new URL(url).searchParams.get("redirect_uri")!; await sign(url); } });
    await expect(fetch(redirect)).rejects.toThrow();
  });
});

describe("warden granola connect", () => {
  const io = () => ({ out: (s: string) => out.push(s), err: (s: string) => err.push(s), openUrl: async (url: string) => { await sign(url); } });

  it("connects, checks and disconnects through the CLI", async () => {
    writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\ngranola: { mcp_url: "${fake.mcpUrl}" }\n`, { mode: 0o600 });
    expect(await runCli(["granola", "connect"], io())).toBe(0);
    expect(out.join("\n")).toContain("Connected Granola");
    expect(out.join("\n")).toContain("Connected MCP clients get the new tool list automatically");
    expect(out.join("\n")).toContain("must reconnect");
    expect(existsSync(join(home, "granola", "credentials.enc"))).toBe(true);

    out = [];
    expect(await runCli(["granola", "check"], io())).toBe(0);
    expect(out.join("\n")).toContain("match the pinned list");
    expect(out.join("\n")).toContain("switch_workspace");
    expect(out.join("\n")).toContain("sign_out");

    // A changed schema of an allowed tool fails the check until the owner accepts it.
    fake.state.schema = "v2";
    out = []; err = [];
    expect(await runCli(["granola", "check"], io())).toBe(1);
    expect(err.join("\n")).toContain("search_meetings");
    expect(await runCli(["granola", "check", "--accept"], io())).toBe(0);
    expect(out.join("\n")).toContain("Connected MCP clients get the new tool list automatically");
    out = [];
    expect(await runCli(["granola", "check"], io())).toBe(0);
    expect(out.join("\n")).not.toContain("Connected MCP clients");

    expect(await runCli(["granola", "disconnect"], io())).toBe(0);
    expect(out.join("\n")).toContain("Connected MCP clients get the new tool list automatically");
    expect(existsSync(join(home, "granola", "credentials.enc"))).toBe(false);
  });
});
