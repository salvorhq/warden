import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspect } from "node:util";
import {
  authorizationUrl, checkScopes, exchangeCode, GMAIL_MODIFY, GMAIL_READONLY, gmailAccessOf, NeedsReconnectError, pkcePair, refreshAccess, revokeToken, ScopeError,
} from "../src/google/oauth.js";
import { TokenStore } from "../src/google/tokens.js";
import { startFakeOAuth } from "./helpers/fake-google.js";

let fake: Awaited<ReturnType<typeof startFakeOAuth>> | undefined;
afterEach(async () => { await fake?.close(); fake = undefined; });

describe("authorization URL", () => {
  it("asks for the two Gmail scopes, the two calendar scopes and the two Drive scopes, offline, with PKCE and a login hint", () => {
    const { challenge } = pkcePair();
    const url = new URL(authorizationUrl({ clientId: "cid", clientSecret: "s", authUrl: "https://auth.example/auth", tokenUrl: "", revokeUrl: "" },
      { redirectUri: "https://host.example.ts.net:8443/oauth/google/callback", state: "st", challenge, loginHint: "alex@salvor.example" }));
    expect(url.searchParams.get("scope")).toBe(`${GMAIL_READONLY} https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive`);
    expect(url.searchParams.get("include_granted_scopes")).toBeNull();
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("login_hint")).toBe("alex@salvor.example");
    expect(url.searchParams.get("state")).toBe("st");
  });
});

describe("scopes", () => {
  it("accepts readonly with OpenID scopes and rejects anything else", () => {
    expect(() => checkScopes(`${GMAIL_READONLY} openid email https://www.googleapis.com/auth/userinfo.email`)).not.toThrow();
    expect(() => checkScopes(`${GMAIL_READONLY} https://www.googleapis.com/auth/gmail.send`)).toThrow(ScopeError);
    expect(() => checkScopes("openid")).toThrow(ScopeError);
  });

  it.each(["profile", "https://www.googleapis.com/auth/userinfo.profile"])("refuses the unapproved scope %s", (scope) => {
    expect(() => checkScopes(`${GMAIL_READONLY} ${scope}`)).toThrow(ScopeError);
  });
});

describe("revocation failures", () => {
  it.each(["http", "network"])("reports a %s failure without the token", async (failure) => {
    const secret = "private-revocation-token";
    const client = { clientId: "id", clientSecret: "secret", authUrl: "", tokenUrl: "", revokeUrl: "https://example.invalid/revoke",
      fetchImpl: async () => {
        if (failure === "network") throw new Error(`Transport failure with ${secret}`);
        return new Response(JSON.stringify({ error: secret }), { status: 503 });
      },
    };
    const error = await revokeToken(client, secret).then(() => null, (value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error)).toMatch(/revocation failed/i);
    expect(inspect(error)).not.toContain(secret);
  });

  it("counts a token that Google already ended as revoked, and no other refusal", async () => {
    const revoke = (error: string) => revokeToken({ clientId: "id", clientSecret: "secret", authUrl: "", tokenUrl: "", revokeUrl: "https://example.invalid/revoke",
      fetchImpl: async () => new Response(JSON.stringify({ error }), { status: 400 }) }, "rt-1");
    await expect(revoke("invalid_token")).resolves.toBeUndefined();
    await expect(revoke("invalid_request")).rejects.toThrow("HTTP 400");
  });

  it.each(["exchange", "refresh"])("retains the %s refusal when revocation fails", async (operation) => {
    fake = await startFakeOAuth({ scope: `${GMAIL_READONLY} profile`, refreshScope: `${GMAIL_READONLY} profile` });
    const client = { ...fake.client, fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === fake!.client.revokeUrl) throw new Error("transport with rt-1");
      return fetch(input, init);
    }) as typeof fetch };
    const promise = operation === "exchange"
      ? exchangeCode(client, { code: "good-code", verifier: "good-verifier", redirectUri: "https://h/cb" })
      : refreshAccess(client, "rt-1");
    const error = await promise.then(() => null, (value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).cause).toBeInstanceOf(ScopeError);
    expect((error as Error).message).toMatch(/revocation failed/i);
    expect(inspect(error)).not.toContain("rt-1");
  });

  it("retains the response refusal when revocation fails", async () => {
    fake = await startFakeOAuth({ omitRefreshToken: true });
    const client = { ...fake.client, fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === fake!.client.revokeUrl) return new Response("private-at-1", { status: 500 });
      return fetch(input, init);
    }) as typeof fetch };
    const error = await exchangeCode(client, { code: "good-code", verifier: "good-verifier", redirectUri: "https://h/cb" })
      .then(() => null, (value: unknown) => value);
    expect((error as Error).cause).toMatchObject({ message: expect.stringMatching(/no refresh token/) });
    expect((error as Error).message).toMatch(/revocation failed/i);
    expect(inspect(error)).not.toContain("at-1");
  });
});

describe("token exchange", () => {
  it("returns a token set", async () => {
    fake = await startFakeOAuth();
    const t = await exchangeCode(fake.client, { code: "good-code", verifier: "good-verifier", redirectUri: "https://h/cb" }, () => 1000);
    expect(t).toEqual({ access_token: "at-1", refresh_token: "rt-1", expires_at: 1000 + 3600_000, scope: GMAIL_READONLY });
  });

  it.each(["https://www.googleapis.com/auth/gmail.send", "profile", "https://www.googleapis.com/auth/userinfo.profile"])("refuses and revokes the scope %s", async (scope) => {
    fake = await startFakeOAuth({ scope: `${GMAIL_READONLY} ${scope}` });
    await expect(exchangeCode(fake.client, { code: "good-code", verifier: "good-verifier", redirectUri: "https://h/cb" })).rejects.toBeInstanceOf(ScopeError);
    expect(fake.revoked).toEqual(["rt-1"]);
  });

  it("maps invalid_grant on refresh to NeedsReconnectError", async () => {
    fake = await startFakeOAuth({ refreshError: "invalid_grant" });
    await expect(refreshAccess(fake.client, "rt-1")).rejects.toBeInstanceOf(NeedsReconnectError);
  });

  it("revokes a broader scope returned by refresh", async () => {
    fake = await startFakeOAuth({ refreshScope: `${GMAIL_READONLY} https://www.googleapis.com/auth/gmail.send` });
    await expect(refreshAccess(fake.client, "rt-1")).rejects.toBeInstanceOf(ScopeError);
    expect(fake.revoked).toEqual(["rt-1"]);
  });

  it("revokes an access token when no refresh token returns", async () => {
    fake = await startFakeOAuth({ omitRefreshToken: true });
    await expect(exchangeCode(fake.client, { code: "good-code", verifier: "good-verifier", redirectUri: "https://h/cb" })).rejects.toThrow(/no refresh token/);
    expect(fake.revoked).toEqual(["at-1"]);
  });

  it("rejects and revokes a token with an invalid expiry", async () => {
    fake = await startFakeOAuth({ expiresIn: "bad" });
    await expect(exchangeCode(fake.client, { code: "good-code", verifier: "good-verifier", redirectUri: "https://h/cb" })).rejects.toThrow(/expiry/);
    expect(fake.revoked).toEqual(["rt-1"]);
  });
});

describe("TokenStore", () => {
  it("writes mode 0600 files and refreshes near expiry", async () => {
    fake = await startFakeOAuth();
    const dir = join(mkdtempSync(join(tmpdir(), "warden-google-")), "google");
    let now = 0;
    const store = new TokenStore(dir, () => fake!.client, () => now);
    store.save("salvor", { access_token: "at-1", refresh_token: "rt-1", expires_at: 120_000, scope: GMAIL_READONLY });
    expect(statSync(join(dir, "salvor.json")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(await store.fresh("salvor")).toBe("at-1");
    now = 70_000;
    const refreshed = await store.fresh("salvor");
    expect(refreshed).toMatch(/^at-refreshed-/);
    expect(store.load("salvor")?.refresh_token).toBe("rt-1");
  });

  it("fails without a token file", async () => {
    const store = new TokenStore(join(mkdtempSync(join(tmpdir(), "warden-google-")), "google"), () => { throw new Error("unused"); });
    await expect(store.fresh("nope")).rejects.toBeInstanceOf(NeedsReconnectError);
  });

  it("shares one refresh across concurrent reads", async () => {
    fake = await startFakeOAuth();
    const dir = join(mkdtempSync(join(tmpdir(), "warden-google-")), "google");
    const store = new TokenStore(dir, () => fake!.client, () => 100_000);
    store.save("salvor", { access_token: "at-1", refresh_token: "rt-1", expires_at: 0, scope: GMAIL_READONLY });
    const results = await Promise.all(Array.from({ length: 5 }, () => store.fresh("salvor")));
    expect(new Set(results).size).toBe(1);
    expect(fake.refreshes).toHaveLength(1);
  });

  it("refuses malformed token files and broader saved scopes", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "warden-google-")), "google");
    const store = new TokenStore(dir, () => { throw new Error("unused"); });
    const tokens = { access_token: "at-1", refresh_token: "rt-1", expires_at: Date.now() + 120_000, scope: GMAIL_READONLY };
    store.save("salvor", tokens);
    writeFileSync(join(dir, "salvor.json"), "{bad");
    await expect(store.fresh("salvor")).rejects.toBeInstanceOf(NeedsReconnectError);
    writeFileSync(join(dir, "salvor.json"), JSON.stringify({ ...tokens, scope: `${GMAIL_READONLY} send` }));
    await expect(store.fresh("salvor")).rejects.toBeInstanceOf(ScopeError);
    expect(() => store.save("../escape", tokens)).toThrow(/account ID/);
  });

  it("does not restore a token removed during a refresh", async () => {
    let unblock!: () => void;
    let started!: () => void;
    const reached = new Promise<void>((resolve) => { started = resolve; });
    const wait = new Promise<void>((resolve) => { unblock = resolve; });
    const dir = join(mkdtempSync(join(tmpdir(), "warden-google-")), "google");
    const store = new TokenStore(dir, () => ({ clientId: "id", clientSecret: "secret", authUrl: "", revokeUrl: "", tokenUrl: "https://example.invalid/token",
      fetchImpl: async () => {
        started();
        await wait;
        return new Response(JSON.stringify({ access_token: "next", expires_in: 3600, scope: GMAIL_READONLY }));
      },
    }));
    store.save("salvor", { access_token: "old", refresh_token: "rt", expires_at: 0, scope: GMAIL_READONLY });
    const pending = store.fresh("salvor");
    await reached;
    store.remove("salvor");
    unblock();
    await expect(pending).rejects.toBeInstanceOf(NeedsReconnectError);
    expect(existsSync(join(dir, "salvor.json"))).toBe(false);
  });
});

describe("the Gmail access of a token", () => {
  it.each([
    [GMAIL_MODIFY, { read: true, write: true, missing: [] }], [`${GMAIL_READONLY} ${GMAIL_MODIFY}`, { read: true, write: true, missing: [] }],
    [GMAIL_READONLY, { read: true, write: false, missing: [GMAIL_MODIFY] }], ["openid", { read: false, write: false, missing: [GMAIL_READONLY, GMAIL_MODIFY] }],
  ])("of %s", (scope, access) => { expect(gmailAccessOf(scope)).toEqual(access); });
});
