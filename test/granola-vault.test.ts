import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GranolaVault, type GranolaCredentials } from "../src/granola/credentials.js";
import { GranolaNeedsReconnectError } from "../src/granola/oauth.js";
import { startFakeGranola } from "./helpers/fake-granola.js";

let dir: string;
let fake: Awaited<ReturnType<typeof startFakeGranola>> | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-granola-")); });
afterEach(async () => { rmSync(dir, { recursive: true, force: true }); await fake?.close(); fake = undefined; });

const creds = (over: Partial<GranolaCredentials["tokens"]> = {}): GranolaCredentials => ({
  resource: "https://mcp.example/mcp",
  server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
  client: { client_id: "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
  tokens: { access_token: "SECRET-ACCESS-TOKEN", refresh_token: "SECRET-REFRESH-TOKEN", expires_at: Date.now() + 3_600_000, ...over },
  fingerprint: null,
});

describe("GranolaVault", () => {
  it("stores the tokens encrypted, with private file modes", () => {
    const vault = new GranolaVault(dir);
    vault.save(creds());
    const raw = readFileSync(join(dir, "credentials.enc"), "utf8");
    expect(raw).not.toContain("SECRET-ACCESS-TOKEN");
    expect(raw).not.toContain("SECRET-REFRESH-TOKEN");
    expect(raw).not.toContain("cid");
    expect(statSync(join(dir, "credentials.enc")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "key")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(vault.load()?.tokens.access_token).toBe("SECRET-ACCESS-TOKEN");
  });

  it("uses a new nonce for each save", () => {
    const vault = new GranolaVault(dir);
    vault.save(creds());
    const first = readFileSync(join(dir, "credentials.enc"), "utf8");
    vault.save(creds());
    expect(readFileSync(join(dir, "credentials.enc"), "utf8")).not.toBe(first);
  });

  it("refuses a changed ciphertext or a wrong key", () => {
    const vault = new GranolaVault(dir);
    vault.save(creds());
    const file = join(dir, "credentials.enc");
    const box = JSON.parse(readFileSync(file, "utf8")) as { data: string };
    const data = Buffer.from(box.data, "base64");
    data[0] = data[0]! ^ 1;
    writeFileSync(file, JSON.stringify({ ...box, data: data.toString("base64") }));
    expect(() => vault.load()).toThrow(GranolaNeedsReconnectError);
    vault.save(creds());
    writeFileSync(join(dir, "key"), "00".repeat(32) + "\n");
    expect(() => vault.load()).toThrow(GranolaNeedsReconnectError);
  });

  it("repairs a loose key file mode and returns null when nothing is stored", () => {
    const vault = new GranolaVault(dir);
    expect(vault.load()).toBeNull();
    vault.save(creds());
    chmodSync(join(dir, "key"), 0o644);
    expect(vault.load()).not.toBeNull();
    expect(statSync(join(dir, "key")).mode & 0o777).toBe(0o600);
  });

  it("remove deletes the credentials and the key", () => {
    const vault = new GranolaVault(dir);
    vault.save(creds());
    vault.remove();
    expect(vault.load()).toBeNull();
  });

  it("returns a fresh token without a network call", async () => {
    const vault = new GranolaVault(dir, Date.now, (() => { throw new Error("no network"); }) as never);
    vault.save(creds());
    expect(await vault.fresh()).toBe("SECRET-ACCESS-TOKEN");
  });

  it("refreshes an expiring token once, even for parallel callers, and stores the rotated tokens encrypted", async () => {
    fake = await startFakeGranola();
    const { discover, registerClient, authorizationUrl, exchangeCode, pkcePair } = await import("../src/granola/oauth.js");
    const server = await discover(fake.mcpUrl);
    const client = await registerClient(server, "http://127.0.0.1:5555/callback");
    const { verifier, challenge } = pkcePair();
    const tokens = await exchangeCode(server, client, { code: fake.issueCode(authorizationUrl(server, client, { state: "s", challenge, resource: fake.mcpUrl })), verifier, resource: fake.mcpUrl });
    const vault = new GranolaVault(dir);
    vault.save({ resource: fake.mcpUrl, server, client, tokens: { ...tokens, expires_at: Date.now() + 10_000 }, fingerprint: null });
    const before = fake.tokenRequests.length;
    const [a, b] = await Promise.all([vault.fresh(), vault.fresh()]);
    expect(a).toBe(b);
    expect(fake.tokenRequests.length - before).toBe(1);
    const stored = vault.load()!;
    expect(stored.tokens.access_token).toBe(a);
    expect(stored.tokens.refresh_token).not.toBe(tokens.refresh_token);
    expect(readFileSync(join(dir, "credentials.enc"), "utf8")).not.toContain(a);
  });

  it("invalidate forces a refresh on the next call", async () => {
    const vault = new GranolaVault(dir);
    vault.save(creds());
    vault.invalidate();
    expect(vault.load()!.tokens.expires_at).toBe(0);
  });

  it("reports a missing connection", async () => {
    await expect(new GranolaVault(dir).fresh()).rejects.toBeInstanceOf(GranolaNeedsReconnectError);
  });
});
