import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostedOAuthFlow, hostedRedirects } from "../src/adapters/oauth/hosted.js";
import { localRedirects, loopbackCallbackUrl, tailnetCallbackUrl } from "../src/google/redirect.js";
import { connectGranola } from "../src/granola/connect.js";
import { GranolaVault } from "../src/granola/credentials.js";
import type { OAuthFlow, OAuthSignIn } from "../src/ports/oauth-flow.js";
import { HostedOnlyError } from "../src/ports/profile.js";
import { localOAuthFlow } from "../src/upstream/local-flow.js";
import { startFakeGranola } from "./helpers/fake-granola.js";

let home: string;
let fake: Awaited<ReturnType<typeof startFakeGranola>>;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "warden-oauth-flow-"));
  fake = await startFakeGranola();
});
afterEach(async () => { rmSync(home, { recursive: true, force: true }); await fake.close(); });

describe("the OAuthFlow seam", () => {
  it("a flow from outside supplies the redirect address and the code; the caller keeps the state and the verifier", async () => {
    const vault = new GranolaVault(join(home, "granola"));
    const seen: { signIn?: OAuthSignIn; link?: { url: string; bareCode: boolean }; closed: number } = { closed: 0 };
    const flow: OAuthFlow = {
      begin: async (signIn) => {
        seen.signIn = signIn;
        return {
          redirectUri: "http://127.0.0.1:7412/callback",
          receive: async (link) => { seen.link = link; return fake.issueCode(link.url); },
          close: async () => { seen.closed += 1; },
        };
      },
    };
    const out: string[] = [];
    await connectGranola({ mcpUrl: fake.mcpUrl, vault, out: (line) => out.push(line), openUrl: () => { throw new Error("the local flow must not run"); }, flow });
    expect(seen.signIn).toMatchObject({ label: "Granola", connectCommand: "warden granola connect" });
    expect(seen.signIn!.state.length).toBeGreaterThanOrEqual(32);
    const url = new URL(seen.link!.url);
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:7412/callback");
    expect(url.searchParams.get("state")).toBe(seen.signIn!.state);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    // The flow never sees the verifier: the link carries only the challenge.
    expect(JSON.stringify(seen)).not.toContain("code_verifier");
    expect(seen.closed).toBe(1);
    expect(vault.load()!.tokens.access_token).toMatch(/^gat-/);
    expect(out[0]).toBe("Open this link and sign in to Granola:");
  });

  it("closes the attempt when the sign-in fails, and stores nothing", async () => {
    const vault = new GranolaVault(join(home, "granola"));
    let closed = 0;
    const flow: OAuthFlow = { begin: async () => ({
      redirectUri: "http://127.0.0.1:7412/callback",
      receive: async () => { throw new Error("no code"); },
      close: async () => { closed += 1; },
    }) };
    await expect(connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: () => undefined, flow })).rejects.toThrow("no code");
    expect(closed).toBe(1);
    expect(vault.load()).toBeNull();
  });

  it("the local flow listens only on 127.0.0.1, and frees the port when it closes", async () => {
    const attempt = await localOAuthFlow({ out: () => undefined, openUrl: () => undefined }).begin({ label: "Granola", connectCommand: "warden granola connect", state: "s".repeat(32) });
    expect(attempt.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect((await fetch(`${attempt.redirectUri}?state=wrong&code=abc`)).status).toBe(400);
    await attempt.close();
    await attempt.close();
    await expect(fetch(attempt.redirectUri)).rejects.toThrow();
  });

  it("the local paste flow needs a redirect address and starts no listener", async () => {
    await expect(localOAuthFlow({ out: () => undefined, openUrl: () => undefined, paste: true }).begin({ label: "Notion", connectCommand: "warden notion connect", state: "s" }))
      .rejects.toThrow("A paste sign-in needs a redirect address.");
    const state = "s".repeat(32);
    const attempt = await localOAuthFlow({ out: () => undefined, openUrl: () => { throw new Error("no browser in paste mode"); }, paste: true,
      pasteRedirectUri: "http://127.0.0.1:7412/callback", prompt: async () => `http://127.0.0.1:7412/callback?state=${state}&code=abc123` })
      .begin({ label: "Notion", connectCommand: "warden notion connect", state });
    expect(attempt.redirectUri).toBe("http://127.0.0.1:7412/callback");
    expect(await attempt.receive({ url: "https://provider.example/authorize", bareCode: false })).toBe("abc123");
  });

  it("the hosted flow of this build refuses, and makes no request", async () => {
    const vault = new GranolaVault(join(home, "granola"));
    let fetched = 0;
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => { fetched += 1; return fetch(...args); }) as typeof fetch;
    await expect(connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: () => undefined, flow: hostedOAuthFlow, fetchImpl })).rejects.toThrow(HostedOnlyError);
    await expect(hostedOAuthFlow.begin({ label: "Granola", connectCommand: "x", state: "s" })).rejects.toThrow("not available in self-hosted Warden");
    expect(fetched).toBe(0);
    expect(fake.registrations).toHaveLength(0);
    expect(vault.load()).toBeNull();
    expect(() => hostedRedirects.loopback(7412)).toThrow(HostedOnlyError);
    expect(() => hostedRedirects.tailnet("box.ts.net")).toThrow(HostedOnlyError);
  });

  it("the local redirect policy gives the two local callback addresses", () => {
    expect(localRedirects.loopback(7412)).toBe(loopbackCallbackUrl(7412));
    expect(localRedirects.loopback(7412)).toBe("http://127.0.0.1:7412/oauth/google/callback");
    expect(localRedirects.tailnet("box.ts.net")).toBe(tailnetCallbackUrl("box.ts.net"));
    expect(localRedirects.tailnet("box.ts.net")).toBe("https://box.ts.net:7444/oauth/google/callback");
  });
});
